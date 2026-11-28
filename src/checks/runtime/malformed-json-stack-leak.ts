import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'chaos/malformed-json-stack-leak';

const STACK_TRACE_MARKER_RE =
  /\b(?:SyntaxError|TypeError|ReferenceError)\b|node_modules[\\/]|(?:\r?\n|\\n)\s*at\s+\S+/;

const MUTATION_METHODS = ['POST', 'PUT', 'PATCH'] as const;

function pickMutationMethod(route: DiscoveredApiRoute): string | undefined {
  if (route.router === 'pages') {
    return 'POST';
  }
  for (const method of MUTATION_METHODS) {
    if (route.methods.includes(method)) {
      return method;
    }
  }
  return undefined;
}

/** Sends malformed JSON to API mutation routes and flags 500 crashes or leaked stack traces. */
export const malformedJsonStackLeakCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Malformed JSON 500 & Stack Trace Leak',
  category: 'chaos',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets: Array<{ readonly method: string; readonly urlPath: string }> = [];
    for (const api of ctx.discovery.apiRoutes) {
      if (api.urlPath === '/api/reset') {
        continue;
      }
      const method = pickMutationMethod(api);
      if (method !== undefined) {
        targets.push({ method, urlPath: materializeRoutePath(api.urlPath) });
      }
    }

    if (targets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No POST/PUT/PATCH API routes discovered to fuzz with malformed JSON.',
        evidence: 'Zero mutable API routes found.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const failures: string[] = [];
    const affectedTargets: string[] = [];
    const probeErrors: string[] = [];

    for (const target of targets) {
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          headers: { 'content-type': 'application/json' },
          body: '{bad json',
        });

        const hasStackLeak = STACK_TRACE_MARKER_RE.test(res.bodyText);
        if (res.status >= 500 || hasStackLeak) {
          const reasons: string[] = [];
          if (res.status >= 500) {
            reasons.push(`HTTP ${res.status}`);
          }
          if (hasStackLeak) {
            reasons.push('stack trace markers in body');
          }
          failures.push(`${target.method} ${target.urlPath} (${reasons.join(' + ')})`);
          affectedTargets.push(`${target.method} ${target.urlPath}`);
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${target.method} ${target.urlPath}: ${detail}`);
      }
    }

    if (failures.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `${failures.length} API route(s) crashed with 5xx or leaked stack trace details on malformed JSON.`,
        evidence: failures.join('; '),
        affectedTarget: affectedTargets.join(', '),
        fixHint:
          'Wrap request.json() and input validation in structured try/catch handlers returning HTTP 400 with safe error messages—never expose error.stack in responses.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length === targets.length) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Failed to probe API routes with malformed JSON due to request errors.',
        evidence: probeErrors.join('; '),
        fixHint: 'Verify the target server is reachable and accepting API requests.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${targets.length} API mutation route(s) handled malformed JSON without 5xx or stack leaks.`,
      evidence: `Probed ${targets.map((t) => `${t.method} ${t.urlPath}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
