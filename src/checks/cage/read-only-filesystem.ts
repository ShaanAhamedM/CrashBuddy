import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve, sep } from 'node:path';
import { isSignalAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { getFsErrorCode } from '../../discovery/fs-utils.js';
import type { CageFsWriteViolation } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, parseHttpBaseUrl, probeHttp } from '../http-probe.js';
import { isLoopbackHostname } from '../load/local-guard.js';
import {
  selectCageApiGetTargets,
  selectCageUploadExportPostTargets,
} from './route-targets.js';

const CHECK_ID = 'cage/read-only-filesystem';
const EXPECTED_REALPATH_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM']);

function resolveCanonicalPath(candidatePath: string): string {
  const absPath = resolve(candidatePath);
  const pending: string[] = [];
  let cursor = absPath;

  for (;;) {
    try {
      const canonicalBase = realpathSync(cursor);
      return pending.length > 0 ? resolve(canonicalBase, ...pending.reverse()) : canonicalBase;
    } catch (error: unknown) {
      const code = getFsErrorCode(error);
      if (code !== undefined && !EXPECTED_REALPATH_CODES.has(code)) {
        return absPath;
      }
      const parent = dirname(cursor);
      if (parent === cursor) {
        return absPath;
      }
      pending.push(relative(parent, cursor));
      cursor = parent;
    }
  }
}

function isWithinPrefix(candidate: string, prefix: string): boolean {
  if (prefix === sep) {
    return candidate.startsWith(sep);
  }
  return candidate === prefix || candidate.startsWith(`${prefix}${sep}`);
}

/**
 * Returns true if a reported write target path is permitted on serverless read-only filesystems
 * (`.next/`, `os.tmpdir()`, or POSIX `/tmp` with symlink/realpath resolution, while still flagging
 * non-`.next` writes inside `rootDir` even when `rootDir` itself lives under tmpdir).
 */
export function isAllowedServerlessFsPath(targetPath: string, rootDir: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  if (normalized === '.next' || normalized.startsWith('.next/')) {
    return true;
  }

  const resolvedRoot = resolve(rootDir);
  const canonicalRoot = resolveCanonicalPath(resolvedRoot);
  const resolvedDotNext = resolve(resolvedRoot, '.next');
  const canonicalDotNext = resolve(canonicalRoot, '.next');

  const isRootedPath = normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized);
  const absTarget = isRootedPath ? resolve(normalized) : resolve(resolvedRoot, normalized);
  const canonicalTarget = resolveCanonicalPath(absTarget);

  if (
    isWithinPrefix(absTarget, resolvedDotNext) ||
    isWithinPrefix(canonicalTarget, canonicalDotNext)
  ) {
    return true;
  }

  const allowedTempRoots = new Set<string>([
    resolve(tmpdir()),
    resolveCanonicalPath(tmpdir()),
  ]);
  if (process.platform !== 'win32') {
    allowedTempRoots.add(resolve('/tmp'));
    allowedTempRoots.add(resolveCanonicalPath('/tmp'));
  }

  const rootEqualsTmp = Array.from(allowedTempRoots).some(
    (tmpRoot) => resolvedRoot === tmpRoot || canonicalRoot === tmpRoot,
  );
  const insideProjectRoot =
    !rootEqualsTmp &&
    (isWithinPrefix(absTarget, resolvedRoot) || isWithinPrefix(canonicalTarget, canonicalRoot));
  if (insideProjectRoot) {
    return false;
  }

  for (const tmpRoot of allowedTempRoots) {
    if (isWithinPrefix(absTarget, tmpRoot) || isWithinPrefix(canonicalTarget, tmpRoot)) {
      return true;
    }
  }

  return false;
}

async function triggerStandaloneRoutesIfEmpty(ctx: CheckContext): Promise<readonly string[]> {
  const probeNotes: string[] = [];
  if (ctx.cage === undefined || ctx.localUrl === undefined) {
    return probeNotes;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = parseHttpBaseUrl(ctx.localUrl);
  } catch (urlError: unknown) {
    const detail = urlError instanceof Error ? urlError.message : String(urlError);
    probeNotes.push(`skipped standalone route triggers (${sanitizeForTerminal(detail)})`);
    return probeNotes;
  }

  for (const getRoute of selectCageApiGetTargets(ctx, 10)) {
    if (isSignalAborted(ctx.signal)) {
      throw new Error('Read-only filesystem check aborted.');
    }
    try {
      await probeHttp({
        baseUrl: ctx.localUrl,
        path: getRoute,
        method: 'GET',
        timeoutMs: 3_000,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    } catch (probeError: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw probeError;
      }
      const detail = probeError instanceof Error ? probeError.message : String(probeError);
      probeNotes.push(`GET ${sanitizeForTerminal(getRoute)} probe failed (${sanitizeForTerminal(detail)})`);
    }
  }

  if (!isLoopbackHostname(parsedUrl.hostname) && ctx.allowRemoteLoad !== true) {
    return probeNotes;
  }

  for (const postRoute of selectCageUploadExportPostTargets(ctx, 5)) {
    if (isSignalAborted(ctx.signal)) {
      throw new Error('Read-only filesystem check aborted.');
    }
    try {
      await probeHttp({
        baseUrl: ctx.localUrl,
        path: postRoute,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ crashtestProbe: 'ro-fs-check' }),
        timeoutMs: 3_000,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    } catch (probeError: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw probeError;
      }
      const detail = probeError instanceof Error ? probeError.message : String(probeError);
      probeNotes.push(`POST ${sanitizeForTerminal(postRoute)} probe failed (${sanitizeForTerminal(detail)})`);
    }
  }

  return probeNotes;
}

/** Detects writes outside `os.tmpdir()`, POSIX `/tmp`, and `.next/` that fail with EROFS on serverless platforms. */
export const readOnlyFilesystemCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Serverless Read-Only Filesystem Trap',
  category: 'cage',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();

    if (ctx.cage === undefined) {
      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped read-only filesystem check (Production Cage not active).',
        evidence: 'Run without --no-cage against a local Next.js build to trace runtime disk writes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    let rawViolations = ctx.cage
      .getFsWriteViolations()
      .filter((v) => !isAllowedServerlessFsPath(v.targetPath, ctx.targetPath));

    let probeNotes: readonly string[] = [];
    if (rawViolations.length === 0) {
      probeNotes = await triggerStandaloneRoutesIfEmpty(ctx);
      rawViolations = ctx.cage
        .getFsWriteViolations()
        .filter((v) => !isAllowedServerlessFsPath(v.targetPath, ctx.targetPath));
    }

    const deduped: CageFsWriteViolation[] = [];
    const seenKeys = new Set<string>();
    const uniquePaths: string[] = [];
    const seenPaths = new Set<string>();

    for (const violation of rawViolations) {
      const key = `${violation.op}::${violation.targetPath}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        deduped.push(violation);
      }
      if (!seenPaths.has(violation.targetPath)) {
        seenPaths.add(violation.targetPath);
        uniquePaths.push(sanitizeForTerminal(violation.targetPath));
      }
    }

    if (deduped.length > 0) {
      const proofItems = deduped
        .slice(0, 12)
        .map(
          (item) =>
            `${sanitizeForTerminal(item.op)} -> ${sanitizeForTerminal(item.targetPath)} (will fail with EROFS on Vercel/AWS Lambda)`,
        );
      if (deduped.length > 12) {
        proofItems.push(`...and ${deduped.length - 12} more non-/tmp write operation(s)`);
      }

      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Detected ${deduped.length} forbidden filesystem write operation(s) across ${uniquePaths.length} non-ephemeral path(s) (will crash with EROFS in serverless production).`,
        evidence: proofItems.join('; '),
        affectedTarget: uniquePaths.join(', '),
        fixHint:
          'Never write uploads or runtime artifacts to project folders on Vercel/Lambda (read-only filesystem except /tmp). Stream uploads to object storage (S3/R2/Vercel Blob) or write strictly ephemeral scratch files under os.tmpdir().',
        durationMs: elapsedMs(startedAt),
      };
    }

    const noteSuffix =
      probeNotes.length > 0 ? ` (probe warnings: ${probeNotes.slice(0, 3).join('; ')})` : '';
    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: 'No forbidden project-directory filesystem writes detected during runtime audit.',
      evidence: `All observed app filesystem writes stayed within os.tmpdir(), /tmp, and .next/.${noteSuffix}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
