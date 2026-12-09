import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  makeSecretsInGitHistoryCheck,
  secretsInGitHistoryCheck,
} from '../src/checks/project/secrets-in-git-history.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const run = promisify(execFile);

// Built at run time so this file never holds a key-shaped string that a secret scanner would block.
const FAKE_KEY = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
const OTHER_KEY = ['sk', 'live', '51QwErTy72zzLmnbvcxzasdfgh'].join('_');

afterEach(async () => {
  await cleanupTempDirs();
});

async function git(dir: string, ...args: string[]): Promise<void> {
  await run(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir },
  );
}

async function write(dir: string, path: string, content: string): Promise<void> {
  const full = join(dir, path);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
}

async function commit(dir: string, message: string): Promise<void> {
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-q', '-m', message);
}

async function newRepo(): Promise<string> {
  const dir = await createTempDir();
  await git(dir, 'init', '-q');
  return dir;
}

async function contextOf(dir: string): Promise<CheckContext> {
  return { targetPath: dir, discoveredRoutes: [], discovery: await discoverProject(dir) };
}

describe('config/secrets-in-git-history', () => {
  it('finds a key that was added and later deleted, without printing it', async () => {
    const dir = await newRepo();
    await write(dir, 'src/pay.js', `const key = '${FAKE_KEY}';\n`);
    await commit(dir, 'add payments');
    await write(dir, 'src/pay.js', 'const key = process.env.STRIPE_KEY;\n');
    await commit(dir, 'use env var');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.summary).toContain('1 secret');
    expect(result.evidence).toContain('src/pay.js');
    expect(result.evidence).toMatch(/commit [0-9a-f]{4,}/);
    expect(result.fixHint).toContain('rotate');
    expect(result.locations).toEqual([{ file: 'src/pay.js' }]);
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  it('reports one finding when the same key was added in several commits', async () => {
    const dir = await newRepo();
    await write(dir, 'src/pay.js', `const key = '${FAKE_KEY}';\n`);
    await commit(dir, 'add');
    await write(dir, 'src/pay.js', `// v2\nconst key = '${FAKE_KEY}';\n`);
    await commit(dir, 'touch');
    await write(dir, 'src/pay.js', 'const key = process.env.K;\n');
    await commit(dir, 'remove');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.summary).toContain('1 secret');
  });

  it('finds a deleted .env file, which is the classic leak', async () => {
    const dir = await newRepo();
    await write(dir, '.env', `STRIPE_SECRET_KEY=${FAKE_KEY}\n`);
    await commit(dir, 'oops');
    await rm(join(dir, '.env'));
    await commit(dir, 'remove env');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(false);
    expect(result.locations).toEqual([{ file: '.env' }]);
  });

  it('leaves a key that is still in the files to the hard-coded secrets check', async () => {
    const dir = await newRepo();
    await write(dir, 'src/pay.js', `const key = '${FAKE_KEY}';\n`);
    await commit(dir, 'add');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(true);
    expect(result.evidence).toContain('config/hardcoded-secrets');
  });

  it('reports only the deleted one when one key is gone and another is still there', async () => {
    const dir = await newRepo();
    await write(dir, 'src/a.js', `const a = '${FAKE_KEY}';\n`);
    await write(dir, 'src/b.js', `const b = '${OTHER_KEY}';\n`);
    await commit(dir, 'add both');
    await write(dir, 'src/a.js', 'const a = process.env.A;\n');
    await commit(dir, 'remove one');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(false);
    expect(result.summary).toContain('1 secret');
    expect(result.locations).toEqual([{ file: 'src/a.js' }]);
    expect(result.evidence).toContain('config/hardcoded-secrets');
  });

  it('ignores keys in test and example folders and in env templates', async () => {
    const dir = await newRepo();
    await write(dir, 'tests/fake.js', `const k = '${FAKE_KEY}';\n`);
    await write(dir, '.env.example', `STRIPE_SECRET_KEY=${FAKE_KEY}\n`);
    await commit(dir, 'add');
    await rm(join(dir, 'tests/fake.js'));
    await rm(join(dir, '.env.example'));
    await commit(dir, 'remove');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(true);
  });

  it('passes on a clean history and says how many commits it read', async () => {
    const dir = await newRepo();
    await write(dir, 'a.js', 'export const a = 1;\n');
    await commit(dir, 'one');
    await write(dir, 'b.js', 'export const b = 2;\n');
    await commit(dir, 'two');

    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    expect(result.passed).toBe(true);
    expect(result.evidence).toContain('Read 2 commit');
  });

  it('only reads the newest commits and says so', async () => {
    const dir = await newRepo();
    await write(dir, 'src/pay.js', `const key = '${FAKE_KEY}';\n`);
    await commit(dir, 'add');
    await write(dir, 'src/pay.js', 'const key = process.env.K;\n');
    await commit(dir, 'remove');

    const result = await makeSecretsInGitHistoryCheck({ maxCommits: 1 }).run(await contextOf(dir));
    expect(result.passed).toBe(true);
    expect(result.evidence).toContain('Only the newest 1 commits were read');
  });

  it('is not part of a run for a folder that is not a git repository, and skips when asked for', async () => {
    const dir = await createTempDir();
    await write(dir, 'a.js', 'export {};\n');
    const ctx = await contextOf(dir);
    expect(secretsInGitHistoryCheck.appliesTo?.(ctx)).toBe(false);
    const result = await secretsInGitHistoryCheck.run(ctx);
    expect(result.skipped).toBe(true);
    expect(result.summary).toContain('not a git repository');
  });

  it('skips with the reason when git cannot read the history', async () => {
    const dir = await newRepo();
    const check = makeSecretsInGitHistoryCheck({
      readLines: () => Promise.resolve({ ok: false, reason: 'git is not installed' }),
    });
    const result = await check.run(await contextOf(dir));
    expect(result.skipped).toBe(true);
    expect(result.summary).toContain('git is not installed');
  });

  it('skips on a folder that has a .git folder but no commits yet', async () => {
    const dir = await newRepo();
    const result = await secretsInGitHistoryCheck.run(await contextOf(dir));
    // `git log` fails on a repository with no commits: that is "nothing to read", never a finding.
    expect(result.passed).toBe(true);
  });
});
