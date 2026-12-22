import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { getFsErrorCode, isFsMissingError } from '../discovery/fs-utils.js';
import type { ServerLogSpy } from './log-spy.js';
import { spawnManagedProcess, waitWithTimeout } from './process-tree.js';

const BUSY_RM_CODES = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM']);
const DEFAULT_BUILD_TIMEOUT_MS = 5 * 60_000;
const BUILD_STDIO_DRAIN_WAIT_MS = 2_000;

export interface NextCommand {
  /** Executable launched directly with `shell: false` (typically `process.execPath`). */
  readonly command: string;
  /** Arguments prepended before the Next.js subcommand (e.g., path to Next.js CLI JS entry). */
  readonly baseArgs: readonly string[];
  /** Resolved Next.js CLI entrypoint path, used for diagnostics. */
  readonly entryPath: string;
}

export interface EnsureNextBuildOptions {
  readonly rootDir: string;
  readonly nextCommand: NextCommand;
  readonly forceBuild: boolean;
  readonly logs: ServerLogSpy;
  readonly buildTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Extra variables for `next build`, such as the AI stand-in's address. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

function createBuildAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : '"next build" aborted.',
  );
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function throwIfBuildAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) {
    throw createBuildAbortError(signal);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const PERMISSION_FS_CODES = new Set(['EACCES', 'EPERM']);

type NextPackageLookup =
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'found'; readonly entryPath: string };

function isIgnorableAncestorFsError(error: unknown): boolean {
  const code = getFsErrorCode(error);
  return code !== undefined && PERMISSION_FS_CODES.has(code);
}

async function regularFileExists(
  filePath: string,
  ignorePermissionErrors = false,
): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch (error: unknown) {
    if (isFsMissingError(error) || (ignorePermissionErrors && isIgnorableAncestorFsError(error))) {
      return false;
    }
    throw error;
  }
}

function isPathInsideDir(baseDir: string, candidatePath: string): boolean {
  const rel = relative(baseDir, candidatePath);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

async function inspectNextPackageJson(
  nextPkgDir: string,
  ignorePermissionErrors = false,
): Promise<NextPackageLookup> {
  const pkgJsonPath = join(nextPkgDir, 'package.json');
  let raw: string;
  try {
    raw = await readFile(pkgJsonPath, 'utf8');
  } catch (error: unknown) {
    if (isFsMissingError(error) || (ignorePermissionErrors && isIgnorableAncestorFsError(error))) {
      return { kind: 'missing' };
    }
    if (getFsErrorCode(error) === 'EISDIR') {
      return { kind: 'invalid' };
    }
    throw error;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return { kind: 'invalid' };
    }
    throw new Error(`Unexpected failure while parsing "${pkgJsonPath}"`, { cause: error });
  }

  if (!isRecord(parsed)) {
    return { kind: 'invalid' };
  }

  const binField = parsed['bin'];
  let binRel: string | undefined;
  if (typeof binField === 'string') {
    binRel = binField;
  } else if (isRecord(binField) && typeof binField['next'] === 'string') {
    binRel = binField['next'];
  }

  if (binRel === undefined) {
    return { kind: 'invalid' };
  }

  const resolvedEntry = resolve(nextPkgDir, binRel);
  if (!isPathInsideDir(nextPkgDir, resolvedEntry)) {
    return { kind: 'invalid' };
  }

  return (await regularFileExists(resolvedEntry, ignorePermissionErrors))
    ? { kind: 'found', entryPath: resolvedEntry }
    : { kind: 'invalid' };
}

/**
 * Resolves the target project's local (or monorepo-hoisted) Next.js CLI entrypoint so it
 * can be launched directly with `shell: false` on every OS (avoiding `cmd.exe` command
 * injection and spaces-in-path breakage on Windows).
 */
export async function resolveNextCommand(rootDir: string): Promise<NextCommand> {
  const resolvedRoot = resolve(rootDir);
  const nextPkgDir = join(resolvedRoot, 'node_modules', 'next');

  const projectLookup = await inspectNextPackageJson(nextPkgDir);
  if (projectLookup.kind === 'found') {
    return {
      command: process.execPath,
      baseArgs: [projectLookup.entryPath],
      entryPath: projectLookup.entryPath,
    };
  }

  const defaultJsEntry = join(nextPkgDir, 'dist', 'bin', 'next');
  if (await regularFileExists(defaultJsEntry)) {
    return {
      command: process.execPath,
      baseArgs: [defaultJsEntry],
      entryPath: defaultJsEntry,
    };
  }

  // Fallback for synthetic POSIX fixtures that place an executable directly in node_modules/.bin/next.
  // Never invoke `.cmd` wrappers via a shell on Windows.
  if (process.platform !== 'win32') {
    const posixBin = join(resolvedRoot, 'node_modules', '.bin', 'next');
    if (await regularFileExists(posixBin)) {
      return {
        command: posixBin,
        baseArgs: [],
        entryPath: posixBin,
      };
    }
  }

  if (projectLookup.kind === 'missing') {
    let currentDir = resolvedRoot;
    for (;;) {
      const parentDir = dirname(currentDir);
      if (parentDir === currentDir) {
        break;
      }
      currentDir = parentDir;

      const ancestorNextPkgDir = join(currentDir, 'node_modules', 'next');
      const ancestorLookup = await inspectNextPackageJson(ancestorNextPkgDir, true);
      if (ancestorLookup.kind === 'found') {
        return {
          command: process.execPath,
          baseArgs: [ancestorLookup.entryPath],
          entryPath: ancestorLookup.entryPath,
        };
      }
      if (ancestorLookup.kind === 'invalid') {
        break;
      }
    }
  }

  throw new Error(
    `Next.js CLI not found under "${join(resolvedRoot, 'node_modules')}". Run "npm install" in "${resolvedRoot}" before starting the CrashBuddy harness.`,
  );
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
    await rm(dotNextPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code === undefined || !BUSY_RM_CODES.has(code)) {
      throw error;
    }

    const cacheDir = join(rootDir, 'node_modules', '.cache');
    await mkdir(cacheDir, { recursive: true });
    await rename(dotNextPath, join(cacheDir, `crashbuddy-stale-next-${Date.now()}-${randomUUID()}`));
  }
}

/** Runs `next build` when `.next/BUILD_ID` is absent or `forceBuild` is requested. */
export async function ensureNextProductionBuild(options: EnsureNextBuildOptions): Promise<void> {
  const buildTimeoutMs = options.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS;
  if (!Number.isFinite(buildTimeoutMs) || buildTimeoutMs <= 0) {
    throw new RangeError(
      `buildTimeoutMs must be a positive finite number, received ${String(buildTimeoutMs)}.`,
    );
  }

  throwIfBuildAborted(options.signal);

  const buildIdPath = join(options.rootDir, '.next', 'BUILD_ID');
  if (!options.forceBuild && (await regularFileExists(buildIdPath))) {
    return;
  }

  throwIfBuildAborted(options.signal);

  await cleanDotNextDirectory(options.rootDir);

  throwIfBuildAborted(options.signal);

  const managed = spawnManagedProcess(
    options.nextCommand.command,
    [...options.nextCommand.baseArgs, 'build'],
    {
      cwd: options.rootDir,
      env: {
        ...process.env,
        ...options.extraEnv,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      onStdout: (chunk) => {
        options.logs.push('stdout', chunk);
      },
      onStderr: (chunk) => {
        options.logs.push('stderr', chunk);
      },
      onWarning: (message) => {
        options.logs.push('stderr', `${message}\n`);
      },
    },
  );

  let aborted = false;
  let onAbort: (() => void) | undefined;
  const abortPromise =
    options.signal !== undefined
      ? new Promise<void>((resolveAbort) => {
          onAbort = (): void => {
            aborted = true;
            resolveAbort();
          };
          if (isSignalAborted(options.signal)) {
            onAbort();
          } else {
            options.signal?.addEventListener('abort', onAbort, { once: true });
          }
        })
      : undefined;

  try {
    const waitTarget =
      abortPromise !== undefined
        ? Promise.race([managed.exitPromise, abortPromise])
        : managed.exitPromise;
    const exitedInTime = await waitWithTimeout(waitTarget, buildTimeoutMs);
    if (aborted || isSignalAborted(options.signal)) {
      await managed.stop({ gracePeriodMs: 1_000, forceKillWaitMs: 500 });
      options.logs.flush();
      throw options.signal !== undefined
        ? createBuildAbortError(options.signal)
        : new Error('"next build" aborted.');
    }
    if (!exitedInTime) {
      await managed.stop();
      options.logs.flush();
      const detail = formatRecentStderr(options.logs);
      throw new Error(
        `"next build" timed out after ${buildTimeoutMs}ms.\nRecent stderr:\n${detail}`,
      );
    }

    // Give stdout/stderr a short window to finish draining before stopping any lingering build workers.
    await waitWithTimeout(managed.closePromise, BUILD_STDIO_DRAIN_WAIT_MS);
  } finally {
    if (options.signal !== undefined && onAbort !== undefined) {
      options.signal.removeEventListener('abort', onAbort);
    }
    await managed.stop(
      aborted || isSignalAborted(options.signal)
        ? { gracePeriodMs: 1_000, forceKillWaitMs: 500 }
        : undefined,
    );
    options.logs.flush();
  }

  if (managed.state.error !== undefined) {
    throw new Error(`Failed to execute "next build": ${managed.state.error.message}`, {
      cause: managed.state.error,
    });
  }

  if (managed.state.code !== 0) {
    const detail = formatRecentStderr(options.logs);
    throw new Error(
      `"next build" failed (code=${String(managed.state.code)}, signal=${String(managed.state.signal)}).\nRecent stderr:\n${detail}`,
    );
  }
}
