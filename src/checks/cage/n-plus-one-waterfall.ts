import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CageOutboundEvent } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import { selectCageApiGetTargets, selectCagePageTargets } from './route-targets.js';

const CHECK_ID = 'cage/n-plus-one-waterfall';
const HIGH_WATERFALL_THRESHOLD = 10;
const MEDIUM_WATERFALL_THRESHOLD = 8;

interface WaterfallFinding {
  readonly routePath: string;
  readonly count: number;
  readonly topTargets: string;
}

function formatTopEndpoints(events: readonly CageOutboundEvent[]): string {
  const counts = new Map<string, number>();
  for (const ev of events) {
    const key = `${ev.method} https://${ev.host}${ev.path}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([target, count]) => `${sanitizeForTerminal(target)} (x${count})`)
    .join(', ');
}

/** Detects single page or API requests that fan out into >= 8 (medium) or >= 10 (high) sequential/N+1 outbound calls. */
export const nPlusOneWaterfallCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'N+1 Outbound Request Waterfall',
  category: 'cage',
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
    let maxObservedCalls = 0;

    for (const routePath of candidateRoutes) {
      const beforeIdx = cage.getOutboundEvents().length;
      try {
        await probeHttp({
          baseUrl: req.localUrl,
          path: routePath,
          method: 'GET',
          timeoutMs: 5_000,
        });
      } catch (probeError: unknown) {
        if (probeError instanceof Error) {
          // Probe error may still leave captured outbound events from partial execution.
        }
      }

      const routeEvents = cage.getOutboundEvents().slice(beforeIdx);
      if (routeEvents.length > maxObservedCalls) {
        maxObservedCalls = routeEvents.length;
      }

      if (routeEvents.length >= MEDIUM_WATERFALL_THRESHOLD) {
        findings.push({
          routePath,
          count: routeEvents.length,
          topTargets: formatTopEndpoints(routeEvents),
        });
      }
    }

    if (findings.length > 0) {
      const hasHigh = findings.some((finding) => finding.count >= HIGH_WATERFALL_THRESHOLD);
      return {
        id: CHECK_ID,
        passed: false,
        severity: hasHigh ? 'high' : 'medium',
        summary: `Detected N+1 outbound HTTP waterfall on ${findings.length} route(s) (up to ${maxObservedCalls} external requests per render).`,
        evidence: findings
          .map(
            (f) =>
              `${sanitizeForTerminal(f.routePath)} triggered ${f.count} outbound calls (${f.topTargets})`,
          )
          .join('; '),
        affectedTarget: findings.map((f) => sanitizeForTerminal(f.routePath)).join(', '),
        fixHint:
          'Batch N+1 outbound API/database fetches into bulk endpoints, coalesce concurrent requests with React cache() / Promise.allSettled(), or cache shared lookups.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Zero N+1 outbound HTTP waterfalls across ${candidateRoutes.length} route(s) (max ${maxObservedCalls} call(s) per request).`,
      evidence: `Audited routes: ${candidateRoutes.map((r) => sanitizeForTerminal(r)).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
