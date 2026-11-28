import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { runAutocannonBurst } from './autocannon-runner.js';
import { requireLoadTargetUrl } from './local-guard.js';

const CHECK_ID = 'concurrency/missing-rate-limit';

const AUTH_BURST_SEGMENT_RE =
  /^(?:login|signin|sign-in|auth|register|signup|sign-up|reset-password|forgot-password|otp|verify)$/;

const AUTH_PROBE_BODY = JSON.stringify({
  email: 'probe@crashtest.invalid',
  password: 'wrong-password',
});

export interface MissingRateLimitOptions {
  readonly connections?: number;
  readonly amount?: number;
  readonly timeoutSeconds?: number;
}

function isAuthBurstRoute(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => {
      const lower = segment.toLowerCase();
      return (
        AUTH_BURST_SEGMENT_RE.test(lower) ||
        /(?:^|[-_])(?:login|signin|sign-in|signup|sign-up|reset-password|forgot-password|otp)(?:$|[-_])/.test(
          lower,
        )
      );
    });
}

function hasRateLimitHeaders(headers: Readonly<Record<string, string>>): boolean {
  if (headers['retry-after'] !== undefined) {
    return true;
  }
  const xRemaining = headers['x-ratelimit-remaining']?.trim();
  if (xRemaining === '0') {
    return true;
  }
  const stdRemaining = headers['ratelimit-remaining']?.trim();
  return stdRemaining === '0';
}

/** Creates the missing rate-limit check with optional burst sizing for unit tests. */
export function createMissingRateLimitCheck(
  options: MissingRateLimitOptions = {},
): CheckPlugin {
  const connections = options.connections ?? 10;
  const amount = options.amount ?? 35;
  const timeoutSeconds = options.timeoutSeconds ?? 5;

  return {
    id: CHECK_ID,
    name: 'Missing Auth & Brute-Force Rate Limiting',
    category: 'concurrency',
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets: string[] = [];
      const seen = new Set<string>();
      for (const route of ctx.discovery.apiRoutes) {
        if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
          continue;
        }
        if (route.router !== 'pages' && !route.methods.includes('POST')) {
          continue;
        }
        if (!isAuthBurstRoute(route.urlPath)) {
          continue;
        }
        const materialized = materializeRoutePath(route.urlPath);
        if (!seen.has(materialized)) {
          seen.add(materialized);
          targets.push(materialized);
        }
      }

      if (targets.length === 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No auth or brute-force-sensitive POST API routes discovered.',
          evidence: 'Zero discovered POST API routes matched auth/login/signup/otp keywords.',
          durationMs: elapsedMs(startedAt),
        };
      }

      const findings: string[] = [];
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];

      for (const urlPath of targets) {
        try {
          const metrics = await runAutocannonBurst({
            baseUrl: req.localUrl,
            path: urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: AUTH_PROBE_BODY,
            connections,
            amount,
            timeoutSeconds,
          });

          const followUp = await probeHttp({
            baseUrl: req.localUrl,
            path: urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: AUTH_PROBE_BODY,
          });

          const total5xx = metrics.status5xx + (followUp.status >= 500 ? 1 : 0);
          if (total5xx > 0) {
            findings.push(
              `POST ${urlPath} returned ${total5xx} HTTP 5xx error(s) under ${amount}-request burst`,
            );
            affectedTargets.push(urlPath);
            continue;
          }

          const enforced =
            metrics.status429 > 0 ||
            followUp.status === 429 ||
            hasRateLimitHeaders(followUp.headers);

          const nonRouteMiss4xx = Math.max(
            0,
            metrics.status4xx -
              (metrics.statusCodeCounts[404] ?? 0) -
              (metrics.statusCodeCounts[405] ?? 0),
          );
          const processedCount = metrics.status2xx + metrics.status3xx + nonRouteMiss4xx;

          if (!enforced && processedCount > 0) {
            findings.push(
              `POST ${urlPath} processed ${processedCount} rapid requests with 0 HTTP 429 responses (2xx=${metrics.status2xx}, 4xx=${metrics.status4xx}, ${metrics.requestsPerSec} req/s)`,
            );
            affectedTargets.push(urlPath);
          } else if (processedCount === 0 && (metrics.errors > 0 || metrics.timeouts > 0)) {
            probeErrors.push(
              `POST ${urlPath}: errors=${metrics.errors}, timeouts=${metrics.timeouts}`,
            );
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`POST ${urlPath}: ${sanitizeForTerminal(detail)}`);
        }
      }

      if (findings.length > 0) {
        const evidence =
          probeErrors.length > 0
            ? `${findings.join('; ')}; Probe errors: ${probeErrors.join('; ')}`
            : findings.join('; ');
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `${findings.length} auth endpoint(s) lack rate limiting or crashed under brute-force burst.`,
          evidence,
          affectedTarget: affectedTargets.join(', '),
          fixHint:
            'Enforce sliding-window or token-bucket rate limiting (returning HTTP 429 with Retry-After) on login, signup, password reset, and OTP routes.',
          durationMs: elapsedMs(startedAt),
        };
      }

      if (probeErrors.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Rate-limit burst encountered request errors on ${probeErrors.length} endpoint(s).`,
          evidence: probeErrors.join('; '),
          fixHint: 'Verify the target server remains healthy and reachable during burst probes.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `All ${targets.length} auth endpoint(s) enforced rate limiting under burst load.`,
        evidence: `Burst-tested ${targets.map((p) => `POST ${p}`).join(', ')} (${amount} requests, ${connections} connections).`,
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const missingRateLimitCheck: CheckPlugin = createMissingRateLimitCheck();
