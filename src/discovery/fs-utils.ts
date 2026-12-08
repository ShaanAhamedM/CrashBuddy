import type { Dirent } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import type { DiscoveryOperation } from '../types/discovery.js';

/** A filesystem path that could not be inspected. Paths are absolute until mapped by the caller. */
export interface RawFsIssue {
  readonly path: string;
  readonly operation: DiscoveryOperation;
  readonly code: string;
}

/** Mutable collector for filesystem problems found during a scan. */
export type IssueSink = RawFsIssue[];

const MISSING_FS_CODES = new Set(['ENOENT', 'ENOTDIR']);

/** Maximum file size (1 MB) inspected during static source scanning. */
export const MAX_SOURCE_FILE_BYTES = 1024 * 1024;

export interface WalkFilesOptions {
  /** Skip directories whose name starts with '_' (App Router private folders). */
  readonly skipUnderscoreDirs?: boolean;
  /** Directory names skipped at any depth. */
  readonly skipDirsAnywhere?: ReadonlySet<string>;
  /** Directory names skipped only when they sit directly under the walk root. */
  readonly skipDirsAtRoot?: ReadonlySet<string>;
}

type EntryKind = 'file' | 'directory' | 'other';

/** Stable, locale-independent string ordering. */
export function compareOrdinal(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/** Returns the Node.js error code of a filesystem error, if present. */
export function getFsErrorCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/** Returns true when a filesystem error means the path simply does not exist. */
export function isFsMissingError(error: unknown): boolean {
  const code = getFsErrorCode(error);
  return code !== undefined && MISSING_FS_CODES.has(code);
}

/**
 * Records a filesystem error as a scan issue, or rethrows with context when the
 * error is not a filesystem error at all. Missing paths are only recorded when
 * reportMissing is true (e.g., a dangling symlink or a file that vanished mid-scan).
 */
function recordFsError(
  error: unknown,
  path: string,
  operation: DiscoveryOperation,
  issues: IssueSink,
  reportMissing: boolean,
): void {
  const code = getFsErrorCode(error);
  if (code === undefined) {
    throw new Error(`Unexpected failure during ${operation} of "${path}"`, { cause: error });
  }
  if (MISSING_FS_CODES.has(code) && !reportMissing) {
    return;
  }
  issues.push({ path, operation, code });
}

/** Converts an absolute path to a POSIX-style path relative to rootDir. */
export function toPosixRelative(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).split(sep).join('/');
}

/** Checks whether a path exists and is a directory (following symlinks). */
export async function directoryExists(dirPath: string, issues: IssueSink): Promise<boolean> {
  try {
    const stats = await stat(dirPath);
    return stats.isDirectory();
  } catch (error: unknown) {
    recordFsError(error, dirPath, 'stat', issues, false);
    return false;
  }
}

/** Checks whether a path exists and is a regular file (following symlinks). */
export async function fileExists(filePath: string, issues: IssueSink): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch (error: unknown) {
    recordFsError(error, filePath, 'stat', issues, false);
    return false;
  }
}

/**
 * Returns true when `filePath` exists on disk and is larger than `MAX_SOURCE_FILE_BYTES`.
 * Missing or inaccessible paths return false so callers handle them via their normal path.
 */
export async function isOversizedSourceFile(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.size > MAX_SOURCE_FILE_BYTES;
  } catch (error: unknown) {
    if (getFsErrorCode(error) !== undefined) {
      return false;
    }
    throw new Error(`Unexpected failure during stat of "${filePath}"`, { cause: error });
  }
}

/**
 * Reads a UTF-8 text file up to `MAX_SOURCE_FILE_BYTES`. Returns undefined when the file
 * is missing, unreadable, or larger than 1 MB; unreadable files are recorded in issues.
 * Error records never include file contents.
 */
export async function readTextFile(
  filePath: string,
  issues: IssueSink,
  reportMissing = false,
): Promise<string | undefined> {
  try {
    const stats = await stat(filePath);
    if (stats.size > MAX_SOURCE_FILE_BYTES) {
      return undefined;
    }
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    recordFsError(error, filePath, 'read', issues, reportMissing);
    return undefined;
  }
}

/** Classifies a directory entry, following symlinks. Dangling symlinks are recorded. */
export async function resolveEntryKind(
  entry: Dirent,
  entryPath: string,
  issues: IssueSink,
): Promise<EntryKind> {
  if (entry.isFile()) {
    return 'file';
  }
  if (entry.isDirectory()) {
    return 'directory';
  }
  if (!entry.isSymbolicLink()) {
    return 'other';
  }
  try {
    const stats = await stat(entryPath);
    if (stats.isFile()) {
      return 'file';
    }
    return stats.isDirectory() ? 'directory' : 'other';
  } catch (error: unknown) {
    recordFsError(error, entryPath, 'stat', issues, true);
    return 'other';
  }
}

/** Lists a directory, recording unreadable directories in issues. */
export async function listDirectory(
  dirPath: string,
  issues: IssueSink,
  reportMissing = true,
): Promise<Dirent[]> {
  try {
    return await readdir(dirPath, { withFileTypes: true });
  } catch (error: unknown) {
    recordFsError(error, dirPath, 'readdir', issues, reportMissing);
    return [];
  }
}

function shouldSkipDir(name: string, depth: number, options: WalkFilesOptions): boolean {
  if (options.skipDirsAnywhere?.has(name) === true) {
    return true;
  }
  if (depth === 0 && options.skipDirsAtRoot?.has(name) === true) {
    return true;
  }
  return options.skipUnderscoreDirs === true && name.startsWith('_');
}

interface WalkState {
  readonly options: WalkFilesOptions;
  readonly issues: IssueSink;
  /** Real paths of the directories on the current branch, used to break symlink cycles. */
  readonly ancestors: Set<string>;
  readonly collected: string[];
}

async function collectFiles(
  currentDir: string,
  currentReal: string,
  depth: number,
  state: WalkState,
): Promise<void> {
  const entries = await listDirectory(currentDir, state.issues);

  for (const entry of entries) {
    const entryPath = join(currentDir, entry.name);
    const kind = await resolveEntryKind(entry, entryPath, state.issues);
    if (kind === 'file') {
      try {
        const stats = await stat(entryPath);
        if (stats.size > MAX_SOURCE_FILE_BYTES) {
          continue;
        }
      } catch (error: unknown) {
        recordFsError(error, entryPath, 'stat', state.issues, true);
        continue;
      }
      state.collected.push(entryPath);
      continue;
    }
    if (kind !== 'directory' || shouldSkipDir(entry.name, depth, state.options)) {
      continue;
    }

    let entryReal = join(currentReal, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        entryReal = await realpath(entryPath);
      } catch (error: unknown) {
        recordFsError(error, entryPath, 'realpath', state.issues, true);
        continue;
      }
    }

    if (state.ancestors.has(entryReal)) {
      state.issues.push({ path: entryPath, operation: 'symlink-cycle', code: 'ELOOP' });
      continue;
    }

    state.ancestors.add(entryReal);
    await collectFiles(entryPath, entryReal, depth + 1, state);
    state.ancestors.delete(entryReal);
  }
}

/**
 * Recursively walks a directory, following symlinks while breaking cycles.
 * Unreadable paths are recorded in issues instead of crashing the scan.
 */
export async function walkFiles(
  dirPath: string,
  issues: IssueSink,
  options: WalkFilesOptions = {},
): Promise<string[]> {
  let rootReal: string;
  try {
    rootReal = await realpath(dirPath);
  } catch (error: unknown) {
    recordFsError(error, dirPath, 'realpath', issues, false);
    return [];
  }

  const state: WalkState = {
    options,
    issues,
    ancestors: new Set([rootReal]),
    collected: [],
  };
  await collectFiles(dirPath, rootReal, 0, state);
  state.collected.sort(compareOrdinal);
  return state.collected;
}
