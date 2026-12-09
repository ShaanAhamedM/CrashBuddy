import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CageFsWriteViolation } from '../types/cage.js';

export type FsViolationEmitter = (record: CageFsWriteViolation) => void;

export interface CageFsTrapConfig {
  readonly rootDir: string;
  readonly telemetryPath: string;
  readonly controlPath?: string;
  readonly realpathSyncFn: typeof import('node:fs').realpathSync;
  readonly constants: typeof import('node:fs').constants;
  readonly emitViolation: FsViolationEmitter;
  /** Platform used to decide path-case rules. Defaults to `process.platform`; injectable for tests. */
  readonly platform?: NodeJS.Platform;
}

export interface MutableFsModules {
  readonly fsMod: Record<string, unknown>;
  readonly fsPromisesMod: Record<string, unknown>;
}

const EXPECTED_REALPATH_ERR_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);

function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

/**
 * Canonicalizes `candidatePath` by resolving symlinks on its nearest existing ancestor
 * and re-attaching any trailing non-existent segments.
 */
export function resolveWithExistingAncestorRealpath(
  candidatePath: string,
  realpathSyncFn: (path: string) => string,
): string {
  const absPath = resolve(candidatePath);
  const pendingSegments: string[] = [];
  let cursor = absPath;

  for (;;) {
    try {
      const canonicalBase = realpathSyncFn(cursor);
      return pendingSegments.length > 0
        ? resolve(canonicalBase, ...pendingSegments.reverse())
        : canonicalBase;
    } catch (realpathError: unknown) {
      const code = getErrnoCode(realpathError);
      if (code !== undefined && !EXPECTED_REALPATH_ERR_CODES.has(code)) {
        return absPath;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return absPath;
      }
      pendingSegments.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

function isWithinPrefix(candidate: string, prefix: string, foldCase = false): boolean {
  const target = foldCase ? candidate.toLowerCase() : candidate;
  const base = foldCase ? prefix.toLowerCase() : prefix;
  if (base === sep) {
    return target.startsWith(sep);
  }
  return target === base || target.startsWith(`${base}${sep}`);
}

/** Windows and macOS file systems ignore letter case by default, so `C:\App` and `c:\app` are one folder. */
function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

function extractPathString(rawPathLike: unknown): string | undefined {
  if (typeof rawPathLike === 'string') {
    return rawPathLike;
  }
  if (Buffer.isBuffer(rawPathLike)) {
    return rawPathLike.toString('utf8');
  }
  if (rawPathLike instanceof URL && rawPathLike.protocol === 'file:') {
    try {
      return fileURLToPath(rawPathLike);
    } catch (urlError: unknown) {
      if (urlError instanceof TypeError) {
        return undefined;
      }
      throw urlError;
    }
  }
  return undefined;
}

function sanitizeTargetPath(
  absTarget: string,
  canonicalTarget: string,
  resolvedRootDir: string,
  canonicalRootDir: string,
): string {
  const relFromCanonical = relative(canonicalRootDir, canonicalTarget);
  if (relFromCanonical !== '' && !relFromCanonical.startsWith('..') && !isAbsolute(relFromCanonical)) {
    return relFromCanonical.split(sep).join('/');
  }

  const relFromResolved = relative(resolvedRootDir, absTarget);
  if (relFromResolved !== '' && !relFromResolved.startsWith('..') && !isAbsolute(relFromResolved)) {
    return relFromResolved.split(sep).join('/');
  }

  const home = resolve(homedir());
  if (isWithinPrefix(absTarget, home)) {
    const relHome = relative(home, absTarget).split(sep).join('/');
    return relHome === '' ? '~' : `~/${relHome}`;
  }

  return absTarget.split(sep).join('/');
}

function isWriteOpenFlags(
  flags: unknown,
  constants: typeof import('node:fs').constants,
): boolean {
  if (flags === undefined || flags === null) {
    return false;
  }
  if (typeof flags === 'string') {
    return flags.includes('w') || flags.includes('a') || flags.includes('+');
  }
  if (typeof flags === 'number') {
    const writeMask =
      constants.O_WRONLY |
      constants.O_RDWR |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_APPEND;
    return (flags & writeMask) !== 0;
  }
  return false;
}

function isCallable(value: unknown): value is (...args: readonly unknown[]) => unknown {
  return typeof value === 'function';
}

function copyMethodMetadata(original: unknown, wrapped: (...args: unknown[]) => unknown): void {
  if (typeof original !== 'function' && (typeof original !== 'object' || original === null)) {
    return;
  }
  for (const sym of Object.getOwnPropertySymbols(original)) {
    const descriptor = Object.getOwnPropertyDescriptor(original, sym);
    if (descriptor !== undefined) {
      Object.defineProperty(wrapped, sym, descriptor);
    }
  }
  for (const key of Object.getOwnPropertyNames(original)) {
    if (key === 'length' || key === 'name' || key === 'prototype') {
      continue;
    }
    const descriptor = Object.getOwnPropertyDescriptor(original, key);
    if (descriptor !== undefined) {
      Object.defineProperty(wrapped, key, descriptor);
    }
  }
}

function collectAllowedTempRoots(
  realpathSyncFn: typeof import('node:fs').realpathSync,
): readonly string[] {
  const roots = new Set<string>();
  const resolvedTmp = resolve(tmpdir());
  roots.add(resolvedTmp);
  roots.add(resolveWithExistingAncestorRealpath(resolvedTmp, realpathSyncFn));

  // On POSIX (macOS / Linux), serverless platforms like Vercel & AWS Lambda explicitly allow `/tmp`
  // even when macOS `os.tmpdir()` points to `/var/folders/.../T/` and `/tmp` symlinks to `/private/tmp`.
  if (process.platform !== 'win32') {
    const posixTmp = resolve('/tmp');
    roots.add(posixTmp);
    roots.add(resolveWithExistingAncestorRealpath(posixTmp, realpathSyncFn));
  }

  return Array.from(roots);
}

/**
 * Installs observe-and-record filesystem write traps on `node:fs` and `node:fs/promises`
 * without altering runtime return values or failing writes, allowing `.next`, `os.tmpdir()`,
 * and POSIX `/tmp` (with full symlink/realpath canonicalization).
 */
export function patchReadOnlyFsTraps(
  modules: MutableFsModules,
  config: CageFsTrapConfig,
): void {
  const foldCase = isCaseInsensitivePlatform(config.platform ?? process.platform);
  const within = (candidate: string, prefix: string): boolean =>
    isWithinPrefix(candidate, prefix, foldCase);
  const foldKey = (value: string): string => (foldCase ? value.toLowerCase() : value);

  const resolvedRootDir = resolve(config.rootDir);
  const canonicalRootDir = resolveWithExistingAncestorRealpath(
    resolvedRootDir,
    config.realpathSyncFn,
  );
  const allowedTempRoots = collectAllowedTempRoots(config.realpathSyncFn);
  const resolvedDotNext = resolve(resolvedRootDir, '.next');
  const canonicalDotNext = resolve(canonicalRootDir, '.next');
  const resolvedTelemetry = resolve(config.telemetryPath);
  const canonicalTelemetry = resolveWithExistingAncestorRealpath(
    resolvedTelemetry,
    config.realpathSyncFn,
  );
  const resolvedControl =
    config.controlPath !== undefined && config.controlPath !== ''
      ? resolve(config.controlPath)
      : undefined;
  const canonicalControl =
    resolvedControl !== undefined
      ? resolveWithExistingAncestorRealpath(resolvedControl, config.realpathSyncFn)
      : undefined;

  const allowedExactFiles = new Set<string>(
    [resolvedTelemetry, canonicalTelemetry, resolvedControl, canonicalControl]
      .filter((item): item is string => item !== undefined)
      .map(foldKey),
  );
  const rootEqualsTmp = allowedTempRoots.some(
    (tmpRoot) =>
      foldKey(canonicalRootDir) === foldKey(tmpRoot) || foldKey(resolvedRootDir) === foldKey(tmpRoot),
  );

  let inTrap = false;

  const inspectWriteTarget = (op: string, rawPathLike: unknown): void => {
    if (inTrap) {
      return;
    }
    inTrap = true;
    try {
      const rawPath = extractPathString(rawPathLike);
      if (rawPath === undefined || rawPath === '' || rawPath.includes('\0')) {
        return;
      }

      const absTarget = resolve(rawPath);
      const canonicalTarget = resolveWithExistingAncestorRealpath(
        absTarget,
        config.realpathSyncFn,
      );

      if (allowedExactFiles.has(foldKey(absTarget)) || allowedExactFiles.has(foldKey(canonicalTarget))) {
        return;
      }

      // 1. Always permit Next.js internal build/runtime writes inside `<rootDir>/.next`.
      if (within(absTarget, resolvedDotNext) || within(canonicalTarget, canonicalDotNext)) {
        return;
      }

      // 2. Always flag writes inside `<rootDir>` outside `.next`, even when a test fixture's
      // `rootDir` itself lives under `os.tmpdir()` or `/tmp` (e.g., Vitest `mkdtemp`).
      const inRootDir =
        !rootEqualsTmp &&
        (within(absTarget, resolvedRootDir) || within(canonicalTarget, canonicalRootDir));
      if (inRootDir) {
        config.emitViolation({
          type: 'fs_write',
          ts: Date.now(),
          op,
          targetPath: sanitizeTargetPath(
            absTarget,
            canonicalTarget,
            resolvedRootDir,
            canonicalRootDir,
          ),
        });
        return;
      }

      // 3. Permit ephemeral scratch writes to `os.tmpdir()` or POSIX `/tmp` (resolving symlinks
      // such as macOS `/var` -> `/private/var` and `/tmp` -> `/private/tmp`).
      if (
        allowedTempRoots.some(
          (tmpRoot) => within(absTarget, tmpRoot) || within(canonicalTarget, tmpRoot),
        )
      ) {
        return;
      }

      config.emitViolation({
        type: 'fs_write',
        ts: Date.now(),
        op,
        targetPath: sanitizeTargetPath(
          absTarget,
          canonicalTarget,
          resolvedRootDir,
          canonicalRootDir,
        ),
      });
    } finally {
      inTrap = false;
    }
  };

  const wrapFsWriteOp = (
    mod: Record<string, unknown>,
    prop: string,
    opName: string,
    pathArgIndexes: readonly number[] = [0],
  ): void => {
    const original = mod[prop];
    if (!isCallable(original)) {
      return;
    }
    const wrapped = function crashbuddyFsTrap(this: unknown, ...args: unknown[]): unknown {
      for (const pathArgIndex of pathArgIndexes) {
        inspectWriteTarget(opName, args[pathArgIndex]);
      }
      return Reflect.apply(original, this, args);
    };
    copyMethodMetadata(original, wrapped);
    mod[prop] = wrapped;
  };

  const wrapFsOpenOp = (mod: Record<string, unknown>, prop: string, opName: string): void => {
    const original = mod[prop];
    if (!isCallable(original)) {
      return;
    }
    const wrapped = function crashbuddyFsOpenTrap(this: unknown, ...args: unknown[]): unknown {
      const candidateFlags = typeof args[1] === 'function' ? undefined : args[1];
      if (isWriteOpenFlags(candidateFlags, config.constants)) {
        inspectWriteTarget(opName, args[0]);
      }
      return Reflect.apply(original, this, args);
    };
    copyMethodMetadata(original, wrapped);
    mod[prop] = wrapped;
  };

  for (const methodName of [
    'writeFile',
    'writeFileSync',
    'appendFile',
    'appendFileSync',
    'mkdir',
    'mkdirSync',
    'mkdtemp',
    'mkdtempSync',
    'createWriteStream',
    // Deleting or shrinking a file fails on a read-only serverless disk just like writing does.
    'unlink',
    'unlinkSync',
    'rm',
    'rmSync',
    'rmdir',
    'rmdirSync',
    'truncate',
    'truncateSync',
  ]) {
    wrapFsWriteOp(modules.fsMod, methodName, `fs.${methodName}`, [0]);
  }
  for (const destMethodName of ['copyFile', 'copyFileSync', 'cp', 'cpSync']) {
    wrapFsWriteOp(modules.fsMod, destMethodName, `fs.${destMethodName}`, [1]);
  }
  // A rename removes the source name and creates the destination name, so both paths count.
  for (const renameMethodName of ['rename', 'renameSync']) {
    wrapFsWriteOp(modules.fsMod, renameMethodName, `fs.${renameMethodName}`, [0, 1]);
  }
  wrapFsOpenOp(modules.fsMod, 'open', 'fs.open');
  wrapFsOpenOp(modules.fsMod, 'openSync', 'fs.openSync');

  for (const methodName of ['writeFile', 'appendFile', 'mkdir', 'mkdtemp', 'unlink', 'rm', 'rmdir', 'truncate']) {
    wrapFsWriteOp(modules.fsPromisesMod, methodName, `fsPromises.${methodName}`, [0]);
  }
  for (const destMethodName of ['copyFile', 'cp']) {
    wrapFsWriteOp(modules.fsPromisesMod, destMethodName, `fsPromises.${destMethodName}`, [1]);
  }
  wrapFsWriteOp(modules.fsPromisesMod, 'rename', 'fsPromises.rename', [0, 1]);
  wrapFsOpenOp(modules.fsPromisesMod, 'open', 'fsPromises.open');
}
