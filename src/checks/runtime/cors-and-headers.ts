import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'config/cors-and-headers';
const EVIL_ORIGIN = 'https://evil.crashtest.invalid';

function collectTargets(ctx: CheckContext): readonly string[] {
  const seen = new Set<string>();
  const paths: string[] = ['/'];
  seen.add('/');

  for (const api of ctx.discovery.apiRoutes) {
    if (api.urlPath === '/api/reset') {
      continue;
    }
    if (api.router === 'pages' || api.methods.includes('GET')) {
      const urlPath = materializeRoutePath(api.urlPath);
      if (!seen.has(urlPath)) {
        seen.add(urlPath);
        paths.push(urlPath);
      }
    }
  }

  return paths;
}

/** Checks CORS origin/credential rules, X-Powered-By exposure, and core HTTP security headers. */
export const corsAndHeadersCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'CORS Wildcard Credentials & Security Headers',
  category: 'config',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets = collectTargets(ctx);
    const corsFailures: string[] = [];
    const headerFindings: string[] = [];
    const affectedTargets = new Set<string>();
    const probeErrors: string[] = [];
    let poweredByReported = false;

    for (const urlPath of targets) {
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: urlPath,
          method: 'GET',
          headers: { origin: EVIL_ORIGIN },
        });

        const acao = res.headers['access-control-allow-origin'];
        const acac = res.headers['access-control-allow-credentials'];
        if (
          (acao === '*' || acao === EVIL_ORIGIN) &&
          acac?.toLowerCase() === 'true'
        ) {
          corsFailures.push(
            `GET ${urlPath} returned Access-Control-Allow-Origin: ${acao} with Access-Control-Allow-Credentials: ${acac}`,
          );
          affectedTargets.add(urlPath);
        }

        const poweredBy = res.headers['x-powered-by'];
        if (!poweredByReported && poweredBy !== undefined && /next\.js/i.test(poweredBy)) {
          poweredByReported = true;
          headerFindings.push(`X-Powered-By "${poweredBy}" exposed (set poweredByHeader: false)`);
          affectedTargets.add(urlPath);
        }

        if (urlPath === '/') {
          const missing: string[] = [];
          if (res.headers['x-content-type-options'] === undefined) {
            missing.push('X-Content-Type-Options');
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
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`GET ${urlPath}: ${detail}`);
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
          'Never combine Access-Control-Allow-Origin: * (or arbitrary reflected origins) with Access-Control-Allow-Credentials: true; enforce an explicit origin allowlist, set poweredByHeader: false, and add CSP/X-Frame-Options/X-Content-Type-Options.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (headerFindings.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'medium',
        summary: 'Missing core security headers or Next.js powered-by fingerprint exposed.',
        evidence: headerFindings.join('; '),
        affectedTarget: Array.from(affectedTargets).join(', '),
        fixHint:
          'Set poweredByHeader: false and configure X-Content-Type-Options: nosniff, X-Frame-Options, and Content-Security-Policy in next.config.ts.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length === targets.length) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Failed to probe CORS and security headers due to request errors.',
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
      evidence: `Probed ${targets.length} GET route(s) with Origin: ${EVIL_ORIGIN}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
