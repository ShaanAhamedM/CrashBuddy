import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

export const SKIPPED_DIRS = new Set([
  'node_modules',
  '.next',
  '.git',
  'dist',
  'coverage',
]);

const MISSING_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'EACCES']);

export interface WalkFilesOptions {
  readonly skipUnderscoreDirs?: boolean;
}

/** Returns true when a filesystem error indicates a missing or inaccessible path. */
export function isFsNotFoundError(error: unknown): boolean {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return MISSING_FS_CODES.has(error.code);
  }
  return false;
}

/** Converts an absolute path to a POSIX-style path relative to rootDir. */
export function toPosixRelative(rootDir: string, fullPath: string): string {
  return relative(rootDir, fullPath).split(sep).join('/');
}

/** Checks whether a path exists and is a directory. */
export async function directoryExists(dirPath: string): Promise<boolean> {
  try {
    const stats = await stat(dirPath);
    return stats.isDirectory();
  } catch (error: unknown) {
    if (isFsNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

/** Checks whether a path exists and is a regular file. */
export async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch (error: unknown) {
    if (isFsNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

/** Reads a UTF-8 text file, returning undefined if missing or inaccessible. */
export async function readTextFileSafe(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (isFsNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

async function collectFiles(
  currentDir: string,
  options: WalkFilesOptions,
  collected: string[],
): Promise<void> {
  let entries;
  try {
    entries = await readdir(currentDir, { withFileTypes: true });
  } catch (error: unknown) {
    if (isFsNotFoundError(error)) {
      return;
    }
    throw error;
  }

  for (const entry of entries) {
    const entryPath = join(currentDir, entry.name);
    if (entry.isDirectory()) {
      if (SKIPPED_DIRS.has(entry.name)) {
        continue;
      }
      if (options.skipUnderscoreDirs === true && entry.name.startsWith('_')) {
        continue;
      }
      await collectFiles(entryPath, options, collected);
    } else if (entry.isFile()) {
      collected.push(entryPath);
    }
  }
}

/** Recursively walks a directory, skipping ignored build/dependency directories. */
export async function walkFiles(
  dirPath: string,
  options: WalkFilesOptions = {},
): Promise<string[]> {
  const collected: string[] = [];
  await collectFiles(dirPath, options, collected);
  collected.sort((a, b) => a.localeCompare(b));
  return collected;
}
