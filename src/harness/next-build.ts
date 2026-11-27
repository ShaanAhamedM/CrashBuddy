import { spawn } from 'node:child_process';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getFsErrorCode, isFsMissingError } from '../discovery/fs-utils.js';
import type { ServerLogSpy } from './log-spy.js';

const BUSY_RM_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);

export interface EnsureNextBuildOptions {
  readonly rootDir: string;
  readonly nextBin: string;
  readonly forceBuild: boolean;
  readonly logs: ServerLogSpy;
}

async function regularFileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch (error: unknown) {
    if (isFsMissingError(error)) {
      return false;
    }
    throw error;
  }
}

/** Resolves the target project's local Next.js CLI binary, throwing a clear error if missing. */
export async function resolveNextBinary(rootDir: string): Promise<string> {
  const binName = process.platform === 'win32' ? 'next.cmd' : 'next';
  const binPath = join(rootDir, 'node_modules', '.bin', binName);

  if (!(await regularFileExists(binPath))) {
    throw new Error(
      `Next.js binary not found at "${binPath}". Run "npm install" in "${rootDir}" before starting the CrashTest harness.`,
    );
  }

  return binPath;
}

function formatRecentStderr(logs: ServerLogSpy, limit: number = 15): string {
  const recent = logs.getStderr().slice(-limit);
  if (recent.length === 0) {
    return '(no stderr output captured)';
  }
  return recent.map((entry) => entry.line).join('\n');
}

async function cleanDotNextDirectory(rootDir: string): Promise<void> {
  const dotNextPath = join(rootDir, '.next');
  try {
    await rm(dotNextPath, { recursive: true, force: true });
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code === undefined || !BUSY_RM_CODES.has(code)) {
      throw error;
    }

    const cacheDir = join(rootDir, 'node_modules', '.cache');
    await mkdir(cacheDir, { recursive: true });
    await rename(dotNextPath, join(cacheDir, `crashtest-stale-next-${Date.now()}`));
  }
}

/** Runs `next build` when `.next/BUILD_ID` is absent or `forceBuild` is requested. */
export async function ensureNextProductionBuild(options: EnsureNextBuildOptions): Promise<void> {
  const buildIdPath = join(options.rootDir, '.next', 'BUILD_ID');
  if (!options.forceBuild && (await regularFileExists(buildIdPath))) {
    return;
  }

  await cleanDotNextDirectory(options.rootDir);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(options.nextBin, ['build'], {
      cwd: options.rootDir,
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
      },
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      options.logs.push('stdout', chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      options.logs.push('stderr', chunk);
    });

    child.once('error', (error: Error) => {
      options.logs.flush();
      reject(new Error(`Failed to execute "next build": ${error.message}`, { cause: error }));
    });

    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
      options.logs.flush();
      if (code === 0) {
        resolve();
        return;
      }

      const detail = formatRecentStderr(options.logs);
      reject(
        new Error(
          `"next build" failed (code=${String(code)}, signal=${String(signal)}).\nRecent stderr:\n${detail}`,
        ),
      );
    });
  });
}
