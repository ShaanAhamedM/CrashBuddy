import { isSignalAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CageOutboundEvent } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import { STACK_TRACE_MARKER_RE } from '../stack-trace.js';
import {
  selectCageApiGetTargets,
  selectCagePageTargets,
} from './route-targets.js';

const CHECK_ID = 'cage/outbound-api-chaos';
const OUTBOUND_PROBE_TIMEOUT_MS = 5_000;
const CHAOS_DELAY_MS = 4_500;
const DELAY_HANG_THRESHOLD_MS = 4_000;

interface DiscoveredOutboundRoute {
  readonly routePath: string;
  readonly targets: readonly string[];
}

function isUnhandledChaosStatus(status: number): boolean {
  // Controlled degraded responses (503 Service Unavailable / 504 Gateway Timeout without stack
  // leaks or stderr crash logs) indicate intentional upstream resilience; 500/502 crashes fail.
  return status >= 500 && status !== 503 && status !== 504;
}

function summarizeTargets(events: readonly CageOutboundEvent[]): readonly string[] {
  const seen = new Set<string>();
  const summary: string[] = [];
  for (const ev of events) {
    const label = `${ev.method} ${ev.host}${ev.path}`;
    if (!seen.has(label)) {
      seen.add(label);
      summary.push(label);
    }
  }
  return summary;
}

/**
 * Discovers routes performing outbound HTTP(S)/fetch calls and injects upstream 503, 429,
 * and 4.5s latency faults to uncover unhandled 500 crashes and missing `AbortSignal.timeout()` guards.
 */
export const outboundApiChaosCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Outbound API Chaos & Timeout Resilience',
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
        summary: 'Skipped outbound API chaos check (Production Cage not active).',
        evidence: 'Run without --no-cage against a local Next.js build to intercept outbound HTTP/fetch calls.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const cage = ctx.cage;
    await cage.setChaosMode({ mode: 'passthrough' });

    const candidateApis = selectCageApiGetTargets(ctx, 15);
    const candidatePages = selectCagePageTargets(ctx, 5);
    const candidateRoutes =
      candidateApis.length > 0 ? [...candidateApis, ...candidatePages] : [...candidatePages];

    const outboundRoutes: DiscoveredOutboundRoute[] = [];
    const discoveryProbeErrors: string[] = [];

    for (const routePath of candidateRoutes) {
      if (isSignalAborted(ctx.signal)) {
        throw new Error('Outbound API chaos check aborted.');
      }
      const beforeCursor = cage.getOutboundCursor();
      try {
        await probeHttp({
          baseUrl: req.localUrl,
          path: routePath,
          method: 'GET',
          timeoutMs: OUTBOUND_PROBE_TIMEOUT_MS,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
      } catch (probeError: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw probeError;
        }
        const detail = probeError instanceof Error ? probeError.message : String(probeError);
        discoveryProbeErrors.push(`${sanitizeForTerminal(routePath)} (${sanitizeForTerminal(detail)})`);
      }

      const routeEvents = cage
        .getOutboundEventsSince(beforeCursor)
        .filter((ev) => ev.chaosMode === 'passthrough');
      if (routeEvents.length > 0) {
        outboundRoutes.push({
          routePath,
          targets: summarizeTargets(routeEvents),
        });
      }
    }

    if (outboundRoutes.length === 0) {
      const priorOutboundCount = cage.getOutboundEvents().length;
      const errNote =
        discoveryProbeErrors.length > 0
          ? ` (discovery probe warnings: ${discoveryProbeErrors.slice(0, 3).join('; ')})`
          : '';
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No GET page or API routes triggered external outbound HTTP/fetch calls during chaos discovery.',
        evidence:
          priorOutboundCount > 0
            ? `Checked ${candidateRoutes.length} route(s); ${priorOutboundCount} earlier outbound call(s) originated from prior non-GET/test activity.${errNote}`
            : `Checked ${candidateRoutes.length} static route(s) in passthrough mode; zero external HTTP calls emitted.${errNote}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const failures: string[] = [];
    const affectedRoutes = new Set<string>();

    try {
      for (const outageMode of ['status-503', 'status-429'] as const) {
        if (isSignalAborted(ctx.signal)) {
          throw new Error('Outbound API chaos check aborted.');
        }
        await cage.setChaosMode({ mode: outageMode });

        for (const route of outboundRoutes) {
          if (isSignalAborted(ctx.signal)) {
            throw new Error('Outbound API chaos check aborted.');
          }
          const safeRoute = sanitizeForTerminal(route.routePath);
          const preLogCursor = ctx.serverLogs?.getCursor() ?? 0;

          try {
            const res = await probeHttp({
              baseUrl: req.localUrl,
              path: route.routePath,
              method: 'GET',
              timeoutMs: OUTBOUND_PROBE_TIMEOUT_MS,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            });
            const hasStackLeak = STACK_TRACE_MARKER_RE.test(res.bodyText);
            // Only real process crashes count here: a handled upstream failure that the app logs is correct behaviour.
            const newCrashes = ctx.serverLogs?.getFatalCrashIndicatorsSince(preLogCursor) ?? [];

            const unhandledStatus = isUnhandledChaosStatus(res.status);
            if (unhandledStatus || hasStackLeak || newCrashes.length > 0) {
              const markers: string[] = [];
              if (unhandledStatus || res.status >= 500) {
                markers.push(`returned HTTP ${res.status}`);
              }
              if (hasStackLeak) {
                markers.push('exposed error/stack markers in response body');
              }
              if (newCrashes.length > 0) {
                markers.push(`${newCrashes.length} server crash log(s)`);
              }
              affectedRoutes.add(safeRoute);
              failures.push(
                `${safeRoute} under upstream ${outageMode}: ${markers.join(' + ')} (called ${route.targets.map((t) => sanitizeForTerminal(t)).join(', ')})`,
              );
            }
          } catch (probeError: unknown) {
            if (isSignalAborted(ctx.signal)) {
              throw probeError;
            }
            const detail = probeError instanceof Error ? probeError.message : String(probeError);
            affectedRoutes.add(safeRoute);
            failures.push(
              `${safeRoute} under upstream ${outageMode}: probe failed (${sanitizeForTerminal(detail)})`,
            );
          }
        }
      }

      if (isSignalAborted(ctx.signal)) {
        throw new Error('Outbound API chaos check aborted.');
      }
      await cage.setChaosMode({ mode: 'delay', delayMs: CHAOS_DELAY_MS });
      for (const route of outboundRoutes) {
        if (isSignalAborted(ctx.signal)) {
          throw new Error('Outbound API chaos check aborted.');
        }
        const safeRoute = sanitizeForTerminal(route.routePath);
        const beforeDelayCursor = cage.getOutboundCursor();

        try {
          const res = await probeHttp({
            baseUrl: req.localUrl,
            path: route.routePath,
            method: 'GET',
            timeoutMs: OUTBOUND_PROBE_TIMEOUT_MS,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          const delayEvents = cage
            .getOutboundEventsSince(beforeDelayCursor)
            .filter((ev) => ev.chaosMode === 'delay');
          const hasStackLeak = STACK_TRACE_MARKER_RE.test(res.bodyText);
          const unhandledStatus = isUnhandledChaosStatus(res.status);
          const unAbortedSlowCall = delayEvents.some(
            (ev) => !ev.aborted && ev.durationMs >= DELAY_HANG_THRESHOLD_MS,
          );
          const stalledWithoutTimeout =
            delayEvents.length > 0 &&
            res.durationMs >= DELAY_HANG_THRESHOLD_MS &&
            delayEvents.every((ev) => !ev.aborted);

          if (unhandledStatus || hasStackLeak || unAbortedSlowCall || stalledWithoutTimeout) {
            affectedRoutes.add(safeRoute);
            if (unAbortedSlowCall || stalledWithoutTimeout) {
              failures.push(
                `${safeRoute} under ${CHAOS_DELAY_MS}ms upstream latency stall: route blocked for ${res.durationMs}ms without aborting upstream call (missing AbortSignal.timeout())`,
              );
            } else {
              failures.push(
                `${safeRoute} under ${CHAOS_DELAY_MS}ms upstream latency stall: returned HTTP ${res.status}${hasStackLeak ? ' with stack trace leak' : ''}`,
              );
            }
          }
        } catch (delayError: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw delayError;
          }
          const detail = delayError instanceof Error ? delayError.message : String(delayError);
          affectedRoutes.add(safeRoute);
          failures.push(
            `${safeRoute} under ${CHAOS_DELAY_MS}ms upstream latency stall: hung/timed out (${sanitizeForTerminal(detail)} — missing AbortSignal.timeout())`,
          );
        }
      }
    } finally {
      await cage.setChaosMode({ mode: 'passthrough' });
    }

    if (failures.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `${affectedRoutes.size} outbound-calling route(s) crashed or hung without timeout protection under upstream API chaos.`,
        evidence: failures.join('; '),
        affectedTarget: Array.from(affectedRoutes).join(', '),
        fixHint:
          'Pass AbortSignal.timeout(2_500) (or lower) to every external fetch/HTTP request, check response.ok before parsing JSON, and return safe degraded 503/fallback responses cleanly.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${outboundRoutes.length} outbound-calling route(s) survived 503, 429, and ${CHAOS_DELAY_MS}ms latency chaos cleanly.`,
      evidence: outboundRoutes
        .map(
          (r) =>
            `${sanitizeForTerminal(r.routePath)} -> [${r.targets.map((t) => sanitizeForTerminal(t)).join(', ')}]`,
        )
        .join('; '),
      durationMs: elapsedMs(startedAt),
    };
  },
};
