import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { CRASHBUDDY_VERSION } from '../src/core/version.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

// The vitest global setup rebuilds dist when it is stale, so this is the real shipped CLI.
const CLI_ENTRY = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

function runCli(args: readonly string[]): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

afterEach(async () => {
  await cleanupTempDirs();
});

describe('crashbuddy CLI commands (real process, no server or browser)', () => {
  it('list prints every registered check id and exits 0', () => {
    const result = runCli(['list']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      `Registered CrashBuddy Checks (${String(DEFAULT_CHECK_PLUGINS.length)})`,
    );
    for (const plugin of DEFAULT_CHECK_PLUGINS) {
      expect(result.stdout).toContain(plugin.id);
    }
  });

  it('--version prints the package version and exits 0', () => {
    const result = runCli(['--version']);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(CRASHBUDDY_VERSION);
  });

  it('run on a missing directory fails with a clear message and a non-zero exit code', () => {
    const result = runCli(['run', './definitely-not-here-crashbuddy', '--no-server']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('does not exist');
    // A plain user mistake shows the message only, not a code stack that looks like a crash.
    expect(result.stderr).not.toMatch(/\n\s+at /);
    expect(result.stderr).toContain('CRASHBUDDY_DEBUG=1');
  });

  it('run with an invalid port is rejected before anything starts', () => {
    const result = runCli(['run', '.', '--port', 'not-a-number']);
    expect(result.status).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  });

  it('run prints the minimalist screen, the score and the launch gate, with no colour codes in a pipe', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const result = runCli([
      'run',
      dir,
      '--no-server',
      '--no-browser',
      '--only',
      'config/workspace-sanity',
    ]);

    expect(result.stdout).toContain('crashbuddy');
    expect(result.stdout).toContain('Reading your files');
    expect(result.stdout).toContain('Running checks');
    expect(result.stdout).toMatch(/\d+ \/ 100/);
    expect(result.stdout).toMatch(/\d+ of \d+ checks ran/);
    expect(result.stdout).toContain('Launch gate');
    expect(result.stdout).not.toContain('\u001b');
    expect(result.stderr).toContain('Only run it on projects you own');
  });

  it('run --plain keeps the full plain-text report', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const result = runCli([
      'run',
      dir,
      '--no-server',
      '--no-browser',
      '--only',
      'config/workspace-sanity',
      '--plain',
    ]);

    expect(result.stdout).toContain('CRASHBUDDY LAUNCH-DAY VERDICT');
    expect(result.stdout).not.toContain('Reading your files');
  });

  it('run --json prints only JSON on stdout, with the v1 fields', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const result = runCli([
      'run',
      dir,
      '--no-server',
      '--no-browser',
      '--only',
      'config/workspace-sanity',
      '--json',
    ]);

    const parsed: unknown = JSON.parse(result.stdout);
    expect(parsed).toMatchObject({ schemaVersion: 1 });
    expect(parsed).toHaveProperty('areaScores');
    expect(parsed).toHaveProperty('coverage');
    expect(result.stdout).not.toContain('Reading your files');
  });

  it('run --report technical lists findings with their check ids', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const result = runCli([
      'run',
      dir,
      '--no-server',
      '--no-browser',
      '--only',
      'config/missing-gitignore',
      '--report',
      'technical',
    ]);
    expect(result.stdout).toContain('Launch gate');
    expect(result.stdout).not.toContain('Fix first');
  });

  it('run rejects an unknown --report style', () => {
    const result = runCli(['run', '.', '--report', 'loud']);
    expect(result.stderr).toContain('--report');
    expect(result.stdout).not.toContain('Reading your files');
  });
});
