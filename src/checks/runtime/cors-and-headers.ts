import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'config/cors-and-headers';
const EVIL_ORIGIN = 'https://evil.crashbuddy.invalid';

interface CorsTarget {
  readonly method: 'GET' | 'OPTIONS';
  readonly urlPath: string;
}

function collectTargets(ctx: CheckContext): readonly CorsTarget[] {
  const seen = new Set<string>();
  const targets: CorsTarget[] = [];

  const add = (method: 'GET' | 'OPTIONS', rawPath: string): void => {
    if (isRouteIgnored(rawPath, ctx.ignoredRoutes)) {
      return;
    }
    const urlPath = materializeRoutePath(rawPath);
    const key = `${method} ${urlPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ method, urlPath });
    }
  };

  add('GET', '/');

  for (const api of ctx.discovery.apiRoutes) {
    if (api.router === 'pages' || api.methods.includes('GET')) {
      add('GET', api.urlPath);
    } else if (api.methods.includes('OPTIONS')) {
      add('OPTIONS', api.urlPath);
    }
  }

  return targets;
}

/** Fix advice for header findings, worded for the project's own stack. */
function headerFixAdvice(ctx: CheckContext): string {
  if (ctx.discovery.isNextJs) {
    return 'Set poweredByHeader: false and configure X-Content-Type-Options: nosniff, X-Frame-Options, and Content-Security-Policy in next.config.ts.';
  }
  return 'Hide the X-Powered-By header and send X-Content-Type-Options: nosniff, X-Frame-Options (or a frame-ancestors rule), and Content-Security-Policy from your framework or web server (for example helmet for Express, the SecurityMiddleware settings for Django, or your server config).';
}

/** Checks CORS origin/credential rules, X-Powered-By exposure, and core HTTP security headers. */
export const corsAndHeadersCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'CORS Wildcard Credentials & Security Headers',
  category: 'config',
  requiresServer: true,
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
        summary: 'No routes selected to probe for CORS and security headers.',
        evidence: 'All candidate routes were excluded by --ignore-routes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const corsFailures: string[] = [];
    const headerFindings: string[] = [];
    const affectedTargets = new Set<string>();
    const probeErrors: string[] = [];
    let poweredByReported = false;

    for (const target of targets) {
      throwIfAborted(ctx.signal, 'CORS and security headers check aborted.');
      const safePath = sanitizeForTerminal(target.urlPath);
      const headers: Record<string, string> =
        target.method === 'OPTIONS'
          ? { origin: EVIL_ORIGIN, 'access-control-request-method': 'POST' }
          : { origin: EVIL_ORIGIN };

      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          headers,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'CORS and security headers check aborted.');

        const acao = res.headers['access-control-allow-origin']?.trim();
        const acac = res.headers['access-control-allow-credentials']?.trim();
        const acaoLower = acao?.toLowerCase();
        if (
          acao !== undefined &&
          (acao === '*' || acaoLower === EVIL_ORIGIN || acaoLower === 'null') &&
          acac?.toLowerCase() === 'true'
        ) {
          corsFailures.push(
            `${target.method} ${safePath} returned Access-Control-Allow-Origin: ${sanitizeForTerminal(acao)} with Access-Control-Allow-Credentials: ${sanitizeForTerminal(acac)}`,
          );
          affectedTargets.add(safePath);
        }

        const poweredBy = res.headers['x-powered-by'];
        if (!poweredByReported && poweredBy !== undefined && poweredBy.trim() !== '') {
          poweredByReported = true;
          const nextHint = /next\.js/i.test(poweredBy) ? ' (set poweredByHeader: false)' : '';
          headerFindings.push(`X-Powered-By "${sanitizeForTerminal(poweredBy)}" exposed${nextHint}`);
          affectedTargets.add(safePath);
        }

        if (target.method === 'GET' && target.urlPath === '/') {
          const missing: string[] = [];
          const xcto = res.headers['x-content-type-options']?.trim().toLowerCase();
          if (xcto !== 'nosniff') {
            missing.push('X-Content-Type-Options: nosniff');
          }
          if (
            res.headers['x-frame-options'] === undefined &&
            res.headers['content-security-policy'] === undefined
          ) {
            missing.push('X-Frame-Options or Content-Security-Policy');
          }
          if (missing.length > 0) {
            headerFindings.push(`GET / missing security headers: ${missing.join(', ')}`);
            affectedTargets.add('/');
          }
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${target.method} ${safePath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (corsFailures.length > 0) {
      const allEvidence = [...corsFailures, ...headerFindings].join('; ');
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Insecure CORS configuration allows untrusted origins with credentials (${corsFailures.length} route(s)).`,
        evidence: allEvidence,
        affectedTarget: Array.from(affectedTargets).join(', '),
        fixHint:
          `Never combine Access-Control-Allow-Origin: * (or arbitrary reflected/null origins) with Access-Control-Allow-Credentials: true; enforce an explicit origin allowlist. ${headerFixAdvice(ctx)}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    if (headerFindings.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'medium',
        summary: 'Missing core security headers, or an X-Powered-By framework fingerprint is exposed.',
        evidence: headerFindings.join('; '),
        affectedTarget: Array.from(affectedTargets).join(', '),
        fixHint: headerFixAdvice(ctx),
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${probeErrors.length} of ${targets.length} route(s) for CORS and security headers.`,
        evidence: probeErrors.join('; '),
        fixHint: 'Verify the target server is reachable on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: 'CORS policy and core HTTP security headers passed.',
      evidence: `Probed ${targets.length} route(s) with Origin: ${EVIL_ORIGIN}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
