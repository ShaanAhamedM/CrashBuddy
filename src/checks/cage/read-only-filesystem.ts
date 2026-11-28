import { tmpdir } from 'node:os';
import { resolve, sep } from 'node:path';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CageFsWriteViolation } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, parseHttpBaseUrl, probeHttp } from '../http-probe.js';
import { isLoopbackHostname } from '../load/local-guard.js';
import {
  selectCageApiGetTargets,
  selectCageUploadExportPostTargets,
} from './route-targets.js';

const CHECK_ID = 'cage/read-only-filesystem';

function isAllowedFsPath(targetPath: string, rootDir: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  if (normalized === '.next' || normalized.startsWith('.next/')) {
    return true;
  }

  const tmpResolved = resolve(tmpdir());
  const targetAbs = normalized.startsWith('/') ? resolve(normalized) : resolve(rootDir, normalized);
  if (targetAbs === tmpResolved || targetAbs.startsWith(`${tmpResolved}${sep}`)) {
    return true;
  }

  const dotNextAbs = resolve(rootDir, '.next');
  return targetAbs === dotNextAbs || targetAbs.startsWith(`${dotNextAbs}${sep}`);
}

async function triggerStandaloneRoutesIfEmpty(ctx: CheckContext): Promise<void> {
  if (ctx.cage === undefined || ctx.localUrl === undefined) {
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = parseHttpBaseUrl(ctx.localUrl);
  } catch (urlError: unknown) {
    if (urlError instanceof Error) {
      return;
    }
    return;
  }

  for (const getRoute of selectCageApiGetTargets(ctx, 10)) {
    try {
      await probeHttp({
        baseUrl: ctx.localUrl,
        path: getRoute,
        method: 'GET',
        timeoutMs: 3_000,
      });
    } catch (probeError: unknown) {
      if (probeError instanceof Error) {
        continue;
      }
    }
  }

  if (!isLoopbackHostname(parsedUrl.hostname) && ctx.allowRemoteLoad !== true) {
    return;
  }

  for (const postRoute of selectCageUploadExportPostTargets(ctx, 5)) {
    try {
      await probeHttp({
        baseUrl: ctx.localUrl,
        path: postRoute,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ crashtestProbe: 'ro-fs-check' }),
        timeoutMs: 3_000,
      });
    } catch (probeError: unknown) {
      if (probeError instanceof Error) {
        continue;
      }
    }
  }
}

/** Detects writes outside `os.tmpdir()` and `.next/` that will fail with EROFS on serverless platforms. */
export const readOnlyFilesystemCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Serverless Read-Only Filesystem Trap',
  category: 'cage',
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
      .filter((v) => !isAllowedFsPath(v.targetPath, ctx.targetPath));

    if (rawViolations.length === 0) {
      await triggerStandaloneRoutesIfEmpty(ctx);
      rawViolations = ctx.cage
        .getFsWriteViolations()
        .filter((v) => !isAllowedFsPath(v.targetPath, ctx.targetPath));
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

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: 'No forbidden project-directory filesystem writes detected during runtime audit.',
      evidence: 'All observed app filesystem writes stayed within os.tmpdir() and .next/.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
