import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'auth/open-admin-routes';

interface ProbeTarget {
  readonly method: string;
  readonly urlPath: string;
}

function isAdminRoutePath(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => {
      const lower = segment.toLowerCase();
      return lower === 'admin' || lower.startsWith('admin-') || lower.endsWith('-admin');
    });
}

function collectAdminTargets(ctx: CheckContext): readonly ProbeTarget[] {
  const seen = new Set<string>();
  const targets: ProbeTarget[] = [];

  const add = (method: string, rawPath: string): void => {
    const urlPath = materializeRoutePath(rawPath);
    const key = `${method} ${urlPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ method, urlPath });
    }
  };

  for (const page of ctx.discovery.pageRoutes) {
    if (isAdminRoutePath(page.urlPath)) {
      add('GET', page.urlPath);
    }
  }

  for (const api of ctx.discovery.apiRoutes) {
    if (isAdminRoutePath(api.urlPath)) {
      const method =
        api.router === 'pages' || api.methods.includes('GET')
          ? 'GET'
          : (api.methods[0] ?? 'GET');
      add(method, api.urlPath);
    }
  }

  return targets;
}

/** Probes discovered admin routes without credentials and fails if any responds HTTP 200. */
export const openAdminRoutesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unauthenticated Admin Routes',
  category: 'auth',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets = collectAdminTargets(ctx);
    if (targets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No admin routes discovered to probe.',
        evidence: 'Zero discovered page or API routes matched an admin path segment.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const exposed: string[] = [];
    const probeErrors: string[] = [];

    for (const target of targets) {
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
        });
        if (res.status === 200) {
          exposed.push(`${target.method} ${target.urlPath} -> HTTP 200 (${res.bodyText.length} chars)`);
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${target.method} ${target.urlPath}: ${detail}`);
      }
    }

    if (exposed.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Found ${exposed.length} admin route(s) returning HTTP 200 without authentication.`,
        evidence: exposed.join('; '),
        affectedTarget: exposed.map((line) => line.split(' -> ')[0] ?? line).join(', '),
        fixHint:
          'Enforce server-side session and admin role verification on every admin page and API handler, returning 401/403 or redirecting unauthenticated users.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length === targets.length) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Failed to probe discovered admin routes due to request errors.',
        evidence: probeErrors.join('; '),
        fixHint: 'Verify the target server is reachable and responding on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${targets.length} discovered admin route(s) rejected unauthenticated access.`,
      evidence: `Probed ${targets.map((t) => `${t.method} ${t.urlPath}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
