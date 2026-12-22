import { afterEach, describe, expect, it } from 'vitest';
import {
  normalizeTableName,
  readMigration,
  supabaseRowLevelSecurityCheck,
  type OpenWritePolicy,
  type TableState,
} from '../src/checks/project/supabase-rls.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function contextFor(files: Record<string, string>): Promise<CheckContext> {
  const root = await createTempDir();
  await writeFixtureFiles(root, files);
  return { targetPath: root, discoveredRoutes: [], discovery: await discoverProject(root) };
}

function read(...migrations: string[]): {
  readonly tables: Map<string, TableState>;
  readonly openWrites: OpenWritePolicy[];
} {
  const tables = new Map<string, TableState>();
  const openWrites: OpenWritePolicy[] = [];
  migrations.forEach((sql, index) => {
    readMigration(`supabase/migrations/${String(index)}.sql`, sql, tables, openWrites);
  });
  return { tables, openWrites };
}

function withoutRls(tables: Map<string, TableState>): string[] {
  return [...tables].filter(([, table]) => !table.rlsOn).map(([name]) => name);
}

describe('normalizeTableName', () => {
  it('puts bare names in the public schema and keeps quoted names as written', () => {
    expect(normalizeTableName('Profiles')).toBe('public.profiles');
    expect(normalizeTableName('public.posts')).toBe('public.posts');
    expect(normalizeTableName('"public"."UserNotes"')).toBe('public.UserNotes');
    expect(normalizeTableName('private . secrets')).toBe('private.secrets');
  });
});

describe('readMigration', () => {
  it('tracks which tables turn row level security on, across files and in order', () => {
    const { tables } = read(
      [
        'create table public.profiles (id uuid primary key);',
        'create table if not exists posts (id bigint);',
        'CREATE TABLE "public"."Orders" (id int);',
        'alter table public.profiles enable row level security;',
      ].join('\n'),
      [
        'alter table only "public"."Orders" enable row level security;',
        'alter table posts enable row level security;',
        // A later migration turns it off again.
        'alter table posts disable row level security;',
      ].join('\n'),
    );
    expect(withoutRls(tables)).toEqual(['public.posts']);
    expect(tables.get('public.posts')).toMatchObject({
      relPath: 'supabase/migrations/0.sql',
      line: 2,
    });
  });

  it('ignores comments, function bodies, temp tables and dropped tables', () => {
    const { tables } = read(
      [
        '-- create table public.old_notes (id int);',
        '/* create table public.drafts (id int); */',
        'create function make() returns void as $$ begin create table public.inner_t (id int); end; $$ language plpgsql;',
        'create temp table scratch (id int);',
        'create table public.tmp_import (id int);',
        'drop table if exists public.tmp_import cascade;',
        'create table private.audit_log (id int);',
      ].join('\n'),
    );
    expect([...tables.keys()]).toEqual(['private.audit_log']);
  });

  it('finds policies that let anyone write, but not read-only or signed-in ones', () => {
    const { openWrites } = read(
      [
        'create policy "anyone can edit" on public.posts for update using (true);',
        'create policy "public read" on public.posts for select using (true);',
        'create policy "members add" on public.comments for insert to authenticated with check (true);',
        'create policy "anon all" on profiles',
        '  for all to anon using (true) with check (true);',
        'create policy "own rows" on public.notes for delete using (auth.uid() = user_id);',
      ].join('\n'),
    );
    expect(openWrites.map((policy) => [policy.table, policy.action, policy.line])).toEqual([
      ['public.posts', 'update', 1],
      ['public.profiles', 'all', 4],
    ]);
  });
});

describe('supabaseRowLevelSecurityCheck', () => {
  it('reports open tables and open policies as high, with file and line', async () => {
    const ctx = await contextFor({
      'supabase/migrations/20240101000000_init.sql': [
        'create table public.profiles (id uuid primary key);',
        'create table public.posts (id bigint);',
        'alter table public.profiles enable row level security;',
        'create policy "edit" on public.profiles for update using (true);',
      ].join('\n'),
    });
    const result = await supabaseRowLevelSecurityCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('table public.posts has no row level security');
    expect(result.evidence).toContain('a policy lets anyone update rows in public.profiles');
    expect(result.locations).toEqual([
      { file: 'supabase/migrations/20240101000000_init.sql', line: 2 },
      { file: 'supabase/migrations/20240101000000_init.sql', line: 4 },
    ]);
  });

  it('passes when every public table has row level security', async () => {
    const ctx = await contextFor({
      'supabase/migrations/1_init.sql':
        'create table public.notes (id int);\nalter table public.notes enable row level security;\n',
    });
    const result = await supabaseRowLevelSecurityCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.summary).toContain('All 1 public Supabase table(s)');
  });

  it('is left out of projects without Supabase SQL', async () => {
    const ctx = await contextFor({ 'db/schema.sql': 'create table users (id int);' });
    expect(supabaseRowLevelSecurityCheck.appliesTo?.(ctx)).toBe(false);
  });
});
