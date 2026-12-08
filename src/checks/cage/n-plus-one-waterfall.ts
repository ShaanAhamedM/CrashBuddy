import { isSignalAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';
import type { CageController } from '../../harness/cage-controller.js';
import type { CageOutboundEvent } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import {
  selectCageApiGetTargets,
  selectCagePageTargets,
} from './route-targets.js';

const CHECK_ID = 'cage/n-plus-one-waterfall';
const HIGH_WATERFALL_THRESHOLD = 10;
const MEDIUM_WATERFALL_THRESHOLD = 8;
const WINDOW_CLOCK_SKEW_MS = 50;

interface WaterfallFinding {
  readonly routePath: string;
  readonly count: number;
  readonly topTargets: string;
}

const NUMERIC_SEGMENT_RE = /^\d+$/;
const UUID_SEGMENT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LONG_HEX_SEGMENT_RE = /^[0-9a-f]{8,}$/i;

/** Collapses ids in a URL path so `/items/1` and `/items/2` become one `/items/:id` signature. */
export function normalizeOutboundPath(path: string): string {
  return path
    .split('/')
    .map((segment) =>
      NUMERIC_SEGMENT_RE.test(segment) ||
      UUID_SEGMENT_RE.test(segment) ||
      LONG_HEX_SEGMENT_RE.test(segment)
        ? ':id'
        : segment,
    )
    .join('/');
}

function countBySignature(events: readonly CageOutboundEvent[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const ev of events) {
    const key = `${ev.method} ${ev.host}${normalizeOutboundPath(ev.path)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Size of the biggest group of repeated calls (same method, host and id-normalized path). */
export function largestRepeatedCallCount(events: readonly CageOutboundEvent[]): number {
  let largest = 0;
  for (const count of countBySignature(events).values()) {
    largest = Math.max(largest, count);
  }
  return largest;
}

function formatTopEndpoints(events: readonly CageOutboundEvent[]): string {
  return Array.from(countBySignature(events).entries())
    .sort((a, b) => b[1] - a[1] || compareOrdinal(a[0], b[0]))
    .slice(0, 3)
    .map(([target, count]) => `${sanitizeForTerminal(target)} (x${count})`)
    .join(', ');
}

async function probeRouteOutboundEvents(options: {
  readonly baseUrl: string;
  readonly routePath: string;
  readonly cage: CageController;
  readonly signal?: AbortSignal;
  readonly probeWarnings: string[];
}): Promise<readonly CageOutboundEvent[]> {
  const beforeCursor = options.cage.getOutboundCursor();
  const windowStartTs = Date.now() - WINDOW_CLOCK_SKEW_MS;

  if (isSignalAborted(options.signal)) {
    throw new Error('N+1 waterfall check aborted.');
  }

  try {
    await probeHttp({
      baseUrl: options.baseUrl,
      path: options.routePath,
      method: 'GET',
      timeoutMs: 5_000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (probeError: unknown) {
    if (isSignalAborted(options.signal)) {
      throw probeError;
    }
    const detail = probeError instanceof Error ? probeError.message : String(probeError);
    options.probeWarnings.push(
      `${sanitizeForTerminal(options.routePath)} (${sanitizeForTerminal(detail)})`,
    );
  }

  const windowEndTs = Date.now() + WINDOW_CLOCK_SKEW_MS;
  // Ignore straggler events left over from prior chaos modes (`delay` / `status-503`) and events
  // outside the probe window so background noise from earlier checks never triggers false positives.
  return options.cage
    .getOutboundEventsSince(beforeCursor)
    .filter(
      (ev) =>
        ev.chaosMode === 'passthrough' && ev.ts >= windowStartTs && ev.ts <= windowEndTs,
    );
}

/** Detects single page or API requests that fan out into >= 8 (medium) or >= 10 (high) sequential/N+1 outbound calls. */
export const nPlusOneWaterfallCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'N+1 Outbound Request Waterfall',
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
        summary: 'Skipped N+1 waterfall check (Production Cage not active).',
        evidence: 'Run without --no-cage against a local Next.js build to count per-request outbound HTTP fan-out.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const cage = ctx.cage;
    await cage.setChaosMode({ mode: 'passthrough' });

    const candidateRoutes = Array.from(
      new Set([...selectCagePageTargets(ctx, 10), ...selectCageApiGetTargets(ctx, 15)]),
    );

    if (candidateRoutes.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No eligible public pages or static GET API routes discovered to audit for N+1 fan-out.',
        evidence: 'All candidate routes were excluded by --ignore-routes or dynamic routing.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const findings: WaterfallFinding[] = [];
    const probeWarnings: string[] = [];
    let maxObservedCalls = 0;

    for (const routePath of candidateRoutes) {
      if (isSignalAborted(ctx.signal)) {
        throw new Error('N+1 waterfall check aborted.');
      }

      const firstEvents = await probeRouteOutboundEvents({
        baseUrl: req.localUrl,
        routePath,
        cage,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        probeWarnings,
      });

      // Only the biggest group of the SAME call (method + host + path with ids collapsed) is an N+1.
      // Many different calls on one page are not.
      const firstRepeatCount = largestRepeatedCallCount(firstEvents);
      let confirmedCount = firstRepeatCount;
      let representativeEvents = firstEvents;

      // Confirm any suspected waterfall with a second isolated probe so one-time cold-start
      // caches or concurrent background stragglers from earlier checks never cause false positives.
      if (firstRepeatCount >= MEDIUM_WATERFALL_THRESHOLD) {
        const confirmEvents = await probeRouteOutboundEvents({
          baseUrl: req.localUrl,
          routePath,
          cage,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          probeWarnings,
        });
        const confirmRepeatCount = largestRepeatedCallCount(confirmEvents);
        confirmedCount = Math.min(firstRepeatCount, confirmRepeatCount);
        representativeEvents = confirmRepeatCount <= firstRepeatCount ? confirmEvents : firstEvents;
      }

      if (confirmedCount > maxObservedCalls) {
        maxObservedCalls = confirmedCount;
      }

      if (confirmedCount >= MEDIUM_WATERFALL_THRESHOLD) {
        findings.push({
          routePath,
          count: confirmedCount,
          topTargets: formatTopEndpoints(representativeEvents),
        });
      }
    }

    if (findings.length > 0) {
      const hasHigh = findings.some((finding) => finding.count >= HIGH_WATERFALL_THRESHOLD);
      return {
        id: CHECK_ID,
        passed: false,
        severity: hasHigh ? 'high' : 'medium',
        summary: `Detected N+1 outbound HTTP waterfall on ${findings.length} route(s) (up to ${maxObservedCalls} repeats of the same external request per render).`,
        evidence: findings
          .map(
            (f) =>
              `${sanitizeForTerminal(f.routePath)} repeated the same outbound call ${f.count} times (${f.topTargets})`,
          )
          .join('; '),
        affectedTarget: findings.map((f) => sanitizeForTerminal(f.routePath)).join(', '),
        fixHint:
          'Batch N+1 outbound API/database fetches into bulk endpoints, coalesce concurrent requests with React cache() / Promise.allSettled(), or cache shared lookups.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const warningSuffix =
      probeWarnings.length > 0 ? ` (probe warnings: ${probeWarnings.slice(0, 3).join('; ')})` : '';
    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Zero N+1 outbound HTTP waterfalls across ${candidateRoutes.length} route(s) (max ${maxObservedCalls} repeat(s) of the same call per request).`,
      evidence: `Audited routes: ${candidateRoutes.map((r) => sanitizeForTerminal(r)).join(', ')}${warningSuffix}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
