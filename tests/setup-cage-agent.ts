import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, '..');
const CAGE_AGENT_PATH = resolve(ROOT_DIR, 'dist', 'cage-agent.mjs');
const TSUP_CLI_PATH = resolve(ROOT_DIR, 'node_modules', 'tsup', 'dist', 'cli-default.js');

/**
 * Ensures `dist/cage-agent.mjs` exists before running standalone Vitest suites.
 */
export default async function setupCageAgent(): Promise<void> {
  try {
    const info = await stat(CAGE_AGENT_PATH);
    if (info.isFile()) {
      return;
    }
  } catch (statError: unknown) {
    if (statError instanceof Error) {
      // Missing build artifact; compile tsup entrypoints below.
    }
  }

  await execFileAsync(process.execPath, [TSUP_CLI_PATH, '--config', 'tsup.config.ts'], {
    cwd: ROOT_DIR,
  });
}
