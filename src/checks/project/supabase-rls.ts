import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import { forEachBoundedFile, makePassResult, makeSkippedResult } from './project-files.js';

const CHECK_ID = 'config/supabase-row-level-security';

/** A quoted or plain name, with an optional schema: users, public.users, "public"."Users". */
const NAME = '((?:"[^"]+"|[\\w$]+)(?:\\s*\\.\\s*(?:"[^"]+"|[\\w$]+))?)';

const CREATE_TABLE_RE = new RegExp(
  `\\bcreate\\s+(?:unlogged\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${NAME}`,
  'gi',
);
const RLS_SWITCH_RE = new RegExp(
  `\\balter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${NAME}\\s+(enable|disable)\\s+row\\s+level\\s+security`,
  'gi',
);
const DROP_TABLE_RE = /\bdrop\s+table\s+(?:if\s+exists\s+)?([^;]+)/gi;
const CREATE_POLICY_RE = /\bcreate\s+policy\b[^;]*/gi;
const POLICY_TABLE_RE = new RegExp(`\\bon\\s+${NAME}`, 'i');
const OPEN_WRITE_RE =
  /\bfor\s+(insert|update|delete|all)\b[^;]*\b(?:using|with\s+check)\s*\(\s*true\s*\)/i;
/** Policies for these roles are not open to the public. */
const PRIVATE_ROLE_RE = /\bto\s+(?:authenticated|service_role|supabase_admin)\b/i;

/** Replaces comments and $$-quoted function bodies with blanks, keeping every line break. */
function blankOutNonCode(sql: string): string {
  const blank = (text: string): string => text.replace(/[^\n]/g, ' ');
  return sql
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, blank)
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/--[^\n]*/g, blank);
}

/** "public"."Users" -> public.users; a bare name is in the public schema. */
export function normalizeTableName(raw: string): string {
  const parts = raw
    .split('.')
    .map((part) => part.trim())
    .map((part) => (part.startsWith('"') ? part.slice(1, -1) : part.toLowerCase()));
  return parts.length === 1 ? `public.${parts[0] ?? ''}` : `${parts[0] ?? ''}.${parts[1] ?? ''}`;
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split('\n').length;
}

export interface TableState {
  readonly relPath: string;
  readonly line: number;
  rlsOn: boolean;
}

export interface OpenWritePolicy {
  readonly relPath: string;
  readonly line: number;
  readonly table: string;
  readonly action: string;
}

/**
 * Follows the migrations in order. `tables` ends up holding every public table still present,
 * with whether row level security is on for it.
 */
export function readMigration(
  relPath: string,
  sql: string,
  tables: Map<string, TableState>,
  openWrites: OpenWritePolicy[],
): void {
  const code = blankOutNonCode(sql);
  // Statements in file order, so a later "disable" wins over an earlier "enable".
  const events: { index: number; apply: () => void }[] = [];

  for (const match of code.matchAll(CREATE_TABLE_RE)) {
    const name = normalizeTableName(match[1] ?? '');
    const line = lineAt(code, match.index);
    events.push({
      index: match.index,
      apply: () => {
        if (!tables.has(name)) {
          tables.set(name, { relPath, line, rlsOn: false });
        }
      },
    });
  }
  for (const match of code.matchAll(RLS_SWITCH_RE)) {
    const name = normalizeTableName(match[1] ?? '');
    const turnOn = (match[2] ?? '').toLowerCase() === 'enable';
    events.push({
      index: match.index,
      apply: () => {
        const table = tables.get(name);
        if (table !== undefined) {
          table.rlsOn = turnOn;
        }
      },
    });
  }
  for (const match of code.matchAll(DROP_TABLE_RE)) {
    const names = (match[1] ?? '')
      .replace(/\b(?:cascade|restrict)\b/gi, '')
      .split(',')
      .map((name) => normalizeTableName(name.trim()));
    events.push({
      index: match.index,
      apply: () => {
        for (const name of names) {
          tables.delete(name);
        }
      },
    });
  }
  events.sort((a, b) => a.index - b.index).forEach((event) => event.apply());

  for (const match of code.matchAll(CREATE_POLICY_RE)) {
    const statement = match[0];
    const open = OPEN_WRITE_RE.exec(statement);
    if (open === null || PRIVATE_ROLE_RE.test(statement)) {
      continue;
    }
    const table = POLICY_TABLE_RE.exec(statement);
    openWrites.push({
      relPath,
      line: lineAt(code, match.index),
      table: table === null ? 'a table' : normalizeTableName(table[1] ?? ''),
      action: (open[1] ?? '').toLowerCase(),
    });
  }
}

function isSupabaseSql(path: string): boolean {
  return path.startsWith('supabase/') && path.toLowerCase().endsWith('.sql');
}

/**
 * Supabase gives every visitor a public key that can query any table in the public schema. Row
 * level security (RLS) is the only thing between that key and the data, so a table without it is
 * open to the internet.
 */
export const supabaseRowLevelSecurityCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Supabase tables without row level security',
  category: 'config',
  description:
    'Reads supabase/migrations and flags public tables that never turn on row level security, and policies that let anyone insert, change or delete rows.',
  requiresServer: false,
  appliesTo: (ctx: CheckContext): boolean => ctx.discovery.projectFiles.some(isSupabaseSql),
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const files = ctx.discovery.projectFiles.filter(isSupabaseSql);
    if (files.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no Supabase SQL files in this project');
    }

    const tables = new Map<string, TableState>();
    const openWrites: OpenWritePolicy[] = [];
    // Migration file names start with a timestamp, so name order is the order they run in.
    const scan = await forEachBoundedFile(ctx, files, ({ relPath, content }) => {
      readMigration(relPath, content, tables, openWrites);
    });

    const findings: ProjectFinding[] = [];
    for (const [name, table] of tables) {
      if (name.startsWith('public.') && !table.rlsOn) {
        findings.push({
          relPath: table.relPath,
          line: table.line,
          severity: 'high',
          message: `${table.relPath}:${String(table.line)}  table ${name} has no row level security, so anyone with the public key can read and change it`,
        });
      }
    }
    for (const policy of openWrites) {
      findings.push({
        relPath: policy.relPath,
        line: policy.line,
        severity: 'high',
        message: `${policy.relPath}:${String(policy.line)}  a policy lets anyone ${policy.action === 'all' ? 'insert, change and delete' : policy.action} rows in ${policy.table}`,
      });
    }

    const publicTables = [...tables.keys()].filter((name) => name.startsWith('public.'));
    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        `All ${String(publicTables.length)} public Supabase table(s) have row level security on.`,
        `Read ${String(scan.scannedCount)} SQL file(s).`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: 'Supabase data is open to anyone who has the public key in your site.',
      fixHint:
        'Add "alter table <name> enable row level security;" for every public table, then add policies that only let a user reach their own rows, for example using (auth.uid() = user_id). Never use using (true) for insert, update or delete.',
      partial: scan.partial,
    });
  },
};
