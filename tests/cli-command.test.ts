import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { CRASHBUDDY_VERSION } from '../src/core/version.js';

// The vitest global setup rebuilds dist when it is stale, so this is the real shipped CLI.
const CLI_ENTRY = resolve(import.meta.dirname, '..', 'dist', 'cli.js');

function runCli(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('crashbuddy CLI commands (real process, no server or browser)', () => {
  it('list prints every registered check id and exits 0', () => {
    const result = runCli(['list']);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Registered CrashBuddy Checks (${String(DEFAULT_CHECK_PLUGINS.length)})`);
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
  });

  it('run with an invalid port is rejected before anything starts', () => {
    const result = runCli(['run', '.', '--port', 'not-a-number']);
    expect(result.status).not.toBe(0);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
