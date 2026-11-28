import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'auth/fail-open-proxy-bypass';

const BLOCKED_STATUSES = new Set([401, 403, 301, 302, 303, 307, 308]);

const BYPASS_HEADERS: ReadonlyArray<{ readonly name: string; readonly value: string }> = [
  { name: 'x-internal-bypass', value: 'true' },
  { name: 'x-middleware-subrequest', value: 'middleware' },
  { name: 'x-forwarded-for', value: '127.0.0.1' },
];

function collectGetCandidates(ctx: CheckContext): readonly string[] {
  const seen = new Set<string>();
  const paths: string[] = [];

  const add = (rawPath: string): void => {
    const urlPath = materializeRoutePath(rawPath);
    if (!seen.has(urlPath)) {
      seen.add(urlPath);
      paths.push(urlPath);
    }
  };

  for (const page of ctx.discovery.pageRoutes) {
    add(page.urlPath);
  }
  for (const api of ctx.discovery.apiRoutes) {
    if (api.urlPath === '/api/reset') {
      continue;
    }
    if (api.router === 'pages' || api.methods.includes('GET')) {
      add(api.urlPath);
    }
  }

  return paths;
}

/** Tests protected routes for fail-open proxy or middleware header bypasses. */
export const failOpenProxyBypassCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Fail-Open Proxy & Middleware Header Bypass',
  category: 'auth',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    if (ctx.discovery.proxyFile === undefined) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No proxy or middleware file detected.',
        evidence: 'Discovery did not find proxy.{ts,js} or middleware.{ts,js}.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const candidates = collectGetCandidates(ctx);
    const protectedRoutes: Array<{ readonly urlPath: string; readonly baselineStatus: number }> = [];
    const probeErrors: string[] = [];

    for (const urlPath of candidates) {
      try {
        const baseline = await probeHttp({ baseUrl: req.localUrl, path: urlPath });
        if (BLOCKED_STATUSES.has(baseline.status)) {
          protectedRoutes.push({ urlPath, baselineStatus: baseline.status });
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`GET ${urlPath}: ${detail}`);
      }
    }

    if (protectedRoutes.length === 0) {
      if (candidates.length > 0 && probeErrors.length === candidates.length) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: 'Failed to probe routes behind proxy/middleware due to request errors.',
          evidence: probeErrors.join('; '),
          affectedTarget: ctx.discovery.proxyFile,
          fixHint: 'Verify the target server is running and reachable on the configured URL.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `No protected routes blocked unauthenticated GET probes under ${ctx.discovery.proxyFile}.`,
        evidence: `Checked ${candidates.length} route(s); none returned 401/403/30x unauthenticated.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const bypasses: string[] = [];
    const affectedRoutes = new Set<string>();

    for (const route of protectedRoutes) {
      for (const header of BYPASS_HEADERS) {
        try {
          const probed = await probeHttp({
            baseUrl: req.localUrl,
            path: route.urlPath,
            headers: { [header.name]: header.value },
          });
          if (probed.status === 200) {
            bypasses.push(
              `GET ${route.urlPath} flipped from HTTP ${route.baselineStatus} to 200 with header "${header.name}: ${header.value}"`,
            );
            affectedRoutes.add(route.urlPath);
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`GET ${route.urlPath} (${header.name}): ${detail}`);
        }
      }
    }

    if (bypasses.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Proxy guard in ${ctx.discovery.proxyFile} is bypassable via spoofable request headers.`,
        evidence: bypasses.join('; '),
        affectedTarget: `${Array.from(affectedRoutes).join(', ')} (${ctx.discovery.proxyFile})`,
        fixHint:
          'Remove trust in client-supplied bypass headers (x-internal-bypass, x-middleware-subrequest, x-forwarded-for) and verify signed auth inside route handlers and Server Components too.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Tested ${protectedRoutes.length} protected route(s) against spoofable proxy headers without bypass.`,
      evidence: `Checked ${protectedRoutes.map((r) => r.urlPath).join(', ')} with ${BYPASS_HEADERS.map((h) => h.name).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
