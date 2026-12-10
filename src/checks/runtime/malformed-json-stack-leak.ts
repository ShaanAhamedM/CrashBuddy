import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { STACK_TRACE_MARKER_RE, STRONG_STACK_TRACE_MARKER_RE } from '../stack-trace.js';

const CHECK_ID = 'chaos/malformed-json-stack-leak';

const MUTATION_METHODS = ['POST', 'PUT', 'PATCH'] as const;

interface MutationTarget {
  readonly method: string;
  readonly urlPath: string;
}

function collectMutationMethods(route: DiscoveredApiRoute): readonly string[] {
  if (route.router === 'pages') {
    return ['POST'];
  }
  return MUTATION_METHODS.filter((method) => route.methods.includes(method));
}

function collectTargets(ctx: CheckContext): readonly MutationTarget[] {
  const seen = new Set<string>();
  const targets: MutationTarget[] = [];

  for (const api of ctx.discovery.apiRoutes) {
    if (isRouteIgnored(api.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    const urlPath = materializeRoutePath(api.urlPath);
    for (const method of collectMutationMethods(api)) {
      const key = `${method} ${urlPath}`;
      if (!seen.has(key)) {
        seen.add(key);
        targets.push({ method, urlPath });
      }
    }
  }

  return targets;
}

/** Sends malformed JSON to API mutation routes and flags 500 crashes or leaked stack traces. */
export const malformedJsonStackLeakCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Malformed JSON 500 & Stack Trace Leak',
  category: 'chaos',
  requiresServer: true,
  needsApiRoutes: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets = collectTargets(ctx);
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

    const highFailures: string[] = [];
    const nameOnlyFailures: string[] = [];
    const affectedTargets: string[] = [];
    const probeErrors: string[] = [];

    for (const target of targets) {
      throwIfAborted(ctx.signal, 'Malformed JSON stack-leak check aborted.');
      const safeTarget = `${target.method} ${sanitizeForTerminal(target.urlPath)}`;
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          headers: { 'content-type': 'application/json' },
          body: '{bad json',
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Malformed JSON stack-leak check aborted.');

        const hasStrongStackLeak = STRONG_STACK_TRACE_MARKER_RE.test(res.bodyText);
        const hasNameOnlyLeak = !hasStrongStackLeak && STACK_TRACE_MARKER_RE.test(res.bodyText);
        if (res.status >= 500 || hasStrongStackLeak) {
          const reasons: string[] = [];
          if (res.status >= 500) {
            reasons.push(`HTTP ${res.status}`);
          }
          if (hasStrongStackLeak) {
            reasons.push('stack trace markers in body');
          } else if (hasNameOnlyLeak) {
            reasons.push('error class name in body');
          }
          highFailures.push(`${safeTarget} (${reasons.join(' + ')})`);
          affectedTargets.push(safeTarget);
        } else if (hasNameOnlyLeak) {
          nameOnlyFailures.push(`${safeTarget} (error class name in body)`);
          affectedTargets.push(safeTarget);
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${safeTarget}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (highFailures.length > 0) {
      const allFailures = [...highFailures, ...nameOnlyFailures];
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `${allFailures.length} API route(s) crashed with 5xx or leaked stack trace details on malformed JSON.`,
        evidence: allFailures.join('; '),
        affectedTarget: affectedTargets.join(', '),
        fixHint:
          'Wrap request.json() and input validation in structured try/catch handlers returning HTTP 400 with safe error messages—never expose error.stack in responses.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${probeErrors.length} of ${targets.length} API route(s) with malformed JSON.`,
        evidence: [...probeErrors, ...nameOnlyFailures].join('; '),
        ...(affectedTargets.length > 0 ? { affectedTarget: affectedTargets.join(', ') } : {}),
        fixHint: 'Verify the target server is reachable and accepting API requests.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (nameOnlyFailures.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'medium',
        summary: `${nameOnlyFailures.length} API route(s) leaked error class names on malformed JSON.`,
        evidence: nameOnlyFailures.join('; '),
        affectedTarget: affectedTargets.join(', '),
        fixHint:
          'Return a generic HTTP 400 validation message on malformed JSON instead of raw error names (such as SyntaxError or TypeError), because the error class name leaks implementation details.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${targets.length} API mutation route(s) handled malformed JSON without 5xx or stack leaks.`,
      evidence: `Probed ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
