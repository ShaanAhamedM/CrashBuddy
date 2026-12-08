import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { isDynamicUrl } from '../../discovery/route-parser.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { runAutocannonBurst, type AutocannonBurstMetrics } from './autocannon-runner.js';
import { requireLoadTargetUrl } from './local-guard.js';

const CHECK_ID = 'concurrency/api-load-stability';
const DEFAULT_CONNECTIONS = 20;
const DEFAULT_DURATION_SECONDS = 3;
const DEFAULT_TIMEOUT_SECONDS = 5;
const DEFAULT_MAX_API_TARGETS = 5;

export interface ApiLoadStabilityOptions {
  readonly connections?: number;
  readonly durationSeconds?: number;
  readonly timeoutSeconds?: number;
  readonly maxApiTargets?: number;
}

function isExcludedLoadSegment(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => {
      const lower = segment.toLowerCase();
      return (
        lower === 'admin' ||
        lower === 'admins' ||
        lower.startsWith('admin-') ||
        lower.endsWith('-admin') ||
        lower.startsWith('admin_') ||
        lower.endsWith('_admin') ||
        lower.includes('webhook')
      );
    });
}

function selectLoadTargets(
  ctx: CheckContext,
  maxApiTargets: number,
): readonly string[] {
  const targets: string[] = [];
  const seen = new Set<string>();

  if (!isRouteIgnored('/', ctx.ignoredRoutes)) {
    seen.add('/');
    targets.push('/');
  }

  let apiAdded = 0;
  for (const route of ctx.discovery.apiRoutes) {
    if (apiAdded >= maxApiTargets) {
      break;
    }
    if (isDynamicUrl(route.urlPath)) {
      continue;
    }
    if (route.router !== 'pages' && !route.methods.includes('GET')) {
      continue;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    if (isExcludedLoadSegment(route.urlPath)) {
      continue;
    }
    if (!seen.has(route.urlPath)) {
      seen.add(route.urlPath);
      targets.push(route.urlPath);
      apiAdded += 1;
    }
  }

  return targets;
}

function formatMetricsSummary(urlPath: string, metrics: AutocannonBurstMetrics): string {
  return `GET ${sanitizeForTerminal(urlPath)} -> ${metrics.requestsPerSec} req/s, p99=${metrics.p99LatencyMs}ms, 2xx=${metrics.status2xx}, 4xx=${metrics.status4xx}, 5xx=${metrics.status5xx}, timeouts=${metrics.timeouts}, errors=${metrics.errors}`;
}

/** Creates the API and page load stability check with configurable burst parameters. */
export function createApiLoadStabilityCheck(
  options: ApiLoadStabilityOptions = {},
): CheckPlugin {
  const connections = options.connections ?? DEFAULT_CONNECTIONS;
  const durationSeconds = options.durationSeconds ?? DEFAULT_DURATION_SECONDS;
  const timeoutSeconds = options.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const maxApiTargets = options.maxApiTargets ?? DEFAULT_MAX_API_TARGETS;

  if (!Number.isSafeInteger(connections) || connections < 1) {
    throw new RangeError(`connections must be a positive integer, received ${String(connections)}.`);
  }
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new RangeError(
      `durationSeconds must be a positive finite number, received ${String(durationSeconds)}.`,
    );
  }
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new RangeError(
      `timeoutSeconds must be a positive finite number, received ${String(timeoutSeconds)}.`,
    );
  }
  if (!Number.isSafeInteger(maxApiTargets) || maxApiTargets < 0) {
    throw new RangeError(
      `maxApiTargets must be a non-negative integer, received ${String(maxApiTargets)}.`,
    );
  }

  return {
    id: CHECK_ID,
    name: 'API & Page Load Stability',
    category: 'concurrency',
    requiresServer: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets = selectLoadTargets(ctx, maxApiTargets);
      if (targets.length === 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No eligible routes selected for load stability testing.',
          evidence: 'All candidate GET routes were excluded by --ignore-routes.',
          durationMs: elapsedMs(startedAt),
        };
      }

      const logCursor = ctx.serverLogs?.getCursor() ?? 0;
      const metricLines: string[] = [];
      const failedTargets = new Set<string>();
      const failureReasons: string[] = [];

      for (const urlPath of targets) {
        throwIfAborted(ctx.signal, 'API load stability check aborted.');
        const safePath = sanitizeForTerminal(urlPath);
        try {
          const metrics = await runAutocannonBurst({
            baseUrl: req.localUrl,
            path: urlPath,
            method: 'GET',
            connections,
            durationSeconds,
            timeoutSeconds,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });

          metricLines.push(formatMetricsSummary(urlPath, metrics));

          if (
            metrics.totalRequests === 0 ||
            metrics.status5xx > 0 ||
            metrics.timeouts > 0 ||
            metrics.errors > 0
          ) {
            failedTargets.add(safePath);
            failureReasons.push(
              `GET ${safePath} had total=${metrics.totalRequests}, 5xx=${metrics.status5xx}, timeouts=${metrics.timeouts}, errors=${metrics.errors}`,
            );
          }
        } catch (error: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          failedTargets.add(safePath);
          failureReasons.push(`GET ${safePath} failed: ${sanitizeForTerminal(detail)}`);
        }
      }

      throwIfAborted(ctx.signal, 'API load stability check aborted.');

      const newCrashes = ctx.serverLogs?.getCrashIndicatorsSince(logCursor) ?? [];
      if (newCrashes.length > 0) {
        const preview = newCrashes
          .slice(0, 3)
          .map((entry) => sanitizeForTerminal(entry.line))
          .join(' | ');
        failureReasons.push(
          `${newCrashes.length} server crash log line(s) observed during load burst (${preview})`,
        );
      }

      if (failureReasons.length > 0) {
        const evidenceParts = [
          ...failureReasons,
          ...(metricLines.length > 0 ? [`Metrics: ${metricLines.join('; ')}`] : []),
        ];
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Load burst stability failed (${failureReasons.length} issue(s) across ${targets.length} route(s)).`,
          evidence: evidenceParts.join('; '),
          ...(failedTargets.size > 0
            ? { affectedTarget: Array.from(failedTargets).join(', ') }
            : {}),
          fixHint:
            'Investigate HTTP 5xx responses, timeouts, and server stderr exceptions triggered under concurrent load.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `All ${targets.length} route(s) stayed stable under ${connections}-connection load bursts.`,
        evidence: metricLines.join('; '),
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const apiLoadStabilityCheck: CheckPlugin = createApiLoadStabilityCheck();
