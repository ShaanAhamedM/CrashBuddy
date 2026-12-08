import { execFile } from 'node:child_process';
import { readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isFsMissingError } from '../src/discovery/fs-utils.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = resolve(import.meta.dirname, '..');
const SRC_DIR = resolve(ROOT_DIR, 'src');
const TSUP_CLI_PATH = resolve(ROOT_DIR, 'node_modules', 'tsup', 'dist', 'cli-default.js');
const REQUIRED_DIST_ARTIFACTS = [
  resolve(ROOT_DIR, 'dist', 'cli.js'),
  resolve(ROOT_DIR, 'dist', 'cage-agent.mjs'),
] as const;
const ROOT_BUILD_INPUTS = [
  resolve(ROOT_DIR, 'tsup.config.ts'),
  resolve(ROOT_DIR, 'package.json'),
] as const;

async function collectSourceFiles(
  dir: string,
  visitedDirs: Set<string>,
  collected: string[],
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    // Ignore dotfiles such as `.DS_Store` or transient `.fuse_hidden*` mount entries.
    if (entry.name.startsWith('.')) {
      continue;
    }

    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const canonical = await realpath(fullPath);
      if (!visitedDirs.has(canonical)) {
        visitedDirs.add(canonical);
        await collectSourceFiles(fullPath, visitedDirs, collected);
      }
      continue;
    }

    if (entry.isFile()) {
      collected.push(fullPath);
      continue;
    }

    if (entry.isSymbolicLink()) {
      const targetStat = await stat(fullPath);
      if (targetStat.isDirectory()) {
        const canonical = await realpath(fullPath);
        if (!visitedDirs.has(canonical)) {
          visitedDirs.add(canonical);
          await collectSourceFiles(fullPath, visitedDirs, collected);
        }
      } else if (targetStat.isFile()) {
        collected.push(fullPath);
      }
    }
  }
}

async function isDistBuildFresh(): Promise<boolean> {
  let oldestArtifactMtimeMs = Number.POSITIVE_INFINITY;

  for (const artifactPath of REQUIRED_DIST_ARTIFACTS) {
    try {
      const info = await stat(artifactPath);
      if (!info.isFile() || info.size === 0) {
        return false;
      }
      if (info.mtimeMs < oldestArtifactMtimeMs) {
        oldestArtifactMtimeMs = info.mtimeMs;
      }
    } catch (statError: unknown) {
      if (isFsMissingError(statError)) {
        return false;
      }
      throw new Error(`Failed to stat built artifact "${artifactPath}".`, { cause: statError });
    }
  }

  const rootReal = await realpath(SRC_DIR);
  const sourceInputs: string[] = [...ROOT_BUILD_INPUTS];
  await collectSourceFiles(SRC_DIR, new Set([rootReal]), sourceInputs);

  for (const inputPath of sourceInputs) {
    const inputStat = await stat(inputPath);
    if (inputStat.mtimeMs > oldestArtifactMtimeMs) {
      return false;
    }
  }

  return true;
}

/**
 * Ensures both `dist/cli.js` and `dist/cage-agent.mjs` exist and are newer than all build inputs
 * (`src/**`, `tsup.config.ts`, `package.json`) once before any Vitest workers start.
 */
export default async function setupDistArtifacts(): Promise<void> {
  if (await isDistBuildFresh()) {
    return;
  }

  await execFileAsync(process.execPath, [TSUP_CLI_PATH, '--config', 'tsup.config.ts'], {
    cwd: ROOT_DIR,
  });
}
