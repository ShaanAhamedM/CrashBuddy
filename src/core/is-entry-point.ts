import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getFsErrorCode } from '../discovery/fs-utils.js';

/**
 * Non-missing error codes expected when `process.argv[1]` (or a module path) is
 * malformed, inaccessible, not a directory component, or a symlink loop rather
 * than an unexpected filesystem failure. (`ENOENT` is handled separately so
 * missing extensionless entry paths can fall back to extension candidates.)
 */
const UNRESOLVABLE_PATH_ERROR_CODES = new Set([
  'ENOTDIR',
  'ELOOP',
  'EINVAL',
  'ENAMETOOLONG',
  'EACCES',
  'EPERM',
  'ERR_INVALID_ARG_VALUE',
]);

const NON_FILE_URL_ERROR_CODES = new Set([
  'ERR_INVALID_URL',
  'ERR_INVALID_URL_SCHEME',
  'ERR_INVALID_FILE_URL_HOST',
  'ERR_INVALID_FILE_URL_PATH',
]);

/**
 * Extension candidates tried in Node's CommonJS main-module resolution order
 * when `process.argv[1]` is an extensionless path whose literal path does not exist.
 */
const ENTRY_EXTENSION_CANDIDATES = ['.js', '.mjs', '.cjs'] as const;

export type RealpathFn = (targetPath: string) => string;

type CanonicalPathResult =
  | { readonly status: 'resolved'; readonly path: string }
  | { readonly status: 'missing' }
  | { readonly status: 'unresolvable' };

function defaultResolveRealpath(targetPath: string): string {
  try {
    return realpathSync.native(targetPath);
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code === 'ENOSYS' || code === 'UNKNOWN') {
      return realpathSync(targetPath);
    }
    throw error;
  }
}

function resolveCanonicalPath(
  targetPath: string,
  resolveRealpath: RealpathFn,
): CanonicalPathResult {
  try {
    return { status: 'resolved', path: resolveRealpath(targetPath) };
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code === 'ENOENT') {
      return { status: 'missing' };
    }
    if (code !== undefined && UNRESOLVABLE_PATH_ERROR_CODES.has(code)) {
      return { status: 'unresolvable' };
    }
    throw new Error(`Failed to resolve real path for "${targetPath}"`, { cause: error });
  }
}

function resolveEntryCanonicalPath(
  entryArgv1: string,
  resolveRealpath: RealpathFn,
): string | undefined {
  const direct = resolveCanonicalPath(entryArgv1, resolveRealpath);
  if (direct.status === 'resolved') {
    return direct.path;
  }
  if (direct.status !== 'missing' || entryArgv1.endsWith('/') || entryArgv1.endsWith('\\')) {
    return undefined;
  }

  for (const extension of ENTRY_EXTENSION_CANDIDATES) {
    const candidate = resolveCanonicalPath(`${entryArgv1}${extension}`, resolveRealpath);
    if (candidate.status === 'resolved') {
      return candidate.path;
    }
    if (candidate.status !== 'missing') {
      return undefined;
    }
  }

  return undefined;
}

function resolveModuleFilePath(moduleUrl: string): string | undefined {
  try {
    return fileURLToPath(moduleUrl);
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code !== undefined && NON_FILE_URL_ERROR_CODES.has(code)) {
      return undefined;
    }
    throw new Error(`Failed to convert module URL "${moduleUrl}" to a file path`, { cause: error });
  }
}

/**
 * Returns `true` when `entryArgv1` (typically `process.argv[1]`) and `moduleUrl`
 * (typically `import.meta.url`) resolve to the exact same real filesystem path.
 *
 * When `entryArgv1` itself does not exist (`ENOENT`), this also probes Node's
 * extensionless main-module candidates in order (`.js`, `.mjs`, `.cjs`),
 * accepting the first candidate that exists and comparing its canonical path
 * against the module's canonical path.
 *
 * Resolving both sides with realpath handles POSIX bin symlinks (`npx` /
 * `node_modules/.bin`), Windows `.cmd` shims, junctions, 8.3 short paths, and
 * path-casing differences. Missing or non-path `entryArgv1` values safely return
 * `false`; unexpected filesystem errors are rethrown with context.
 */
export function isEntryPoint(
  moduleUrl: string,
  entryArgv1: string | undefined,
  resolveRealpath: RealpathFn = defaultResolveRealpath,
): boolean {
  if (entryArgv1 === undefined || entryArgv1.length === 0) {
    return false;
  }

  const moduleFilePath = resolveModuleFilePath(moduleUrl);
  if (moduleFilePath === undefined) {
    return false;
  }

  const realEntryPath = resolveEntryCanonicalPath(entryArgv1, resolveRealpath);
  if (realEntryPath === undefined) {
    return false;
  }

  const moduleResult = resolveCanonicalPath(moduleFilePath, resolveRealpath);
  if (moduleResult.status !== 'resolved') {
    return false;
  }

  return realEntryPath === moduleResult.path;
}
