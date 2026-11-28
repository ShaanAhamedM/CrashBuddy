import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { isFsMissingError } from '../src/discovery/fs-utils.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, '..');
const CAGE_AGENT_PATH = resolve(ROOT_DIR, 'dist', 'cage-agent.mjs');
const TSUP_CLI_PATH = resolve(ROOT_DIR, 'node_modules', 'tsup', 'dist', 'cli-default.js');
const CAGE_SOURCE_FILES = [
  resolve(ROOT_DIR, 'src', 'harness', 'cage-agent.ts'),
  resolve(ROOT_DIR, 'src', 'harness', 'cage-fs-trap.ts'),
  resolve(ROOT_DIR, 'src', 'harness', 'cage-outbound-trap.ts'),
];

async function isCageBuildFresh(): Promise<boolean> {
  let builtMtimeMs: number;
  try {
    const info = await stat(CAGE_AGENT_PATH);
    if (!info.isFile()) {
      return false;
    }
    builtMtimeMs = info.mtimeMs;
  } catch (statError: unknown) {
    if (isFsMissingError(statError)) {
      return false;
    }
    throw statError;
  }

  for (const srcPath of CAGE_SOURCE_FILES) {
    const srcInfo = await stat(srcPath);
    if (srcInfo.mtimeMs > builtMtimeMs) {
      return false;
    }
  }
  return true;
}

/**
 * Ensures `dist/cage-agent.mjs` exists and is up to date before running standalone Vitest suites.
 */
export default async function setupCageAgent(): Promise<void> {
  if (await isCageBuildFresh()) {
    return;
  }

  await execFileAsync(process.execPath, [TSUP_CLI_PATH, '--config', 'tsup.config.ts'], {
    cwd: ROOT_DIR,
  });
}
