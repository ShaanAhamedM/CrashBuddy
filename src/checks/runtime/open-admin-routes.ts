import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'auth/open-admin-routes';

const PUBLIC_ADMIN_AUTH_SEGMENTS = new Set([
  'login',
  'signin',
  'sign-in',
  'logout',
  'signout',
  'sign-out',
  'auth',
  'callback',
  'forgot-password',
  'reset-password',
]);

interface ProbeTarget {
  readonly method: string;
  readonly urlPath: string;
}

interface ExposedAdminFinding {
  readonly method: string;
  readonly urlPath: string;
  readonly status: number;
  readonly bodyChars: number;
}

function isAdminSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === 'admin' ||
    lower === 'admins' ||
    lower.startsWith('admin-') ||
    lower.endsWith('-admin') ||
    lower.startsWith('admin_') ||
    lower.endsWith('_admin')
  );
}

function isAdminRoutePath(urlPath: string): boolean {
  const segments = urlPath.split('/').filter((segment) => segment.length > 0);
  if (!segments.some(isAdminSegment)) {
    return false;
  }

  // Public admin login/auth pages (e.g. /admin/login) intentionally return HTTP 200.
  const lastSegment = segments[segments.length - 1]?.toLowerCase();
  if (lastSegment !== undefined && PUBLIC_ADMIN_AUTH_SEGMENTS.has(lastSegment)) {
    return false;
  }

  return true;
}

function selectAdminApiMethod(api: DiscoveredApiRoute): string | undefined {
  if (api.router === 'pages' || api.methods.includes('GET')) {
    return 'GET';
  }
  const nonPreflight = api.methods.find((method) => method !== 'OPTIONS' && method !== 'HEAD');
  return nonPreflight;
}

function collectAdminTargets(ctx: CheckContext): readonly ProbeTarget[] {
  const seen = new Set<string>();
  const targets: ProbeTarget[] = [];

  const add = (method: string, rawPath: string): void => {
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

  for (const page of ctx.discovery.pageRoutes) {
    if (isAdminRoutePath(page.urlPath)) {
      add('GET', page.urlPath);
    }
  }

  for (const api of ctx.discovery.apiRoutes) {
    if (isAdminRoutePath(api.urlPath)) {
      const method = selectAdminApiMethod(api);
      if (method !== undefined) {
        add(method, api.urlPath);
      }
    }
  }

  return targets;
}

/** Probes discovered admin routes without credentials and fails if any responds with 2xx. */
export const openAdminRoutesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unauthenticated Admin Routes',
  category: 'auth',
  requiresServer: true,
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

    const exposed: ExposedAdminFinding[] = [];
    const probeErrors: string[] = [];

    for (const target of targets) {
      throwIfAborted(ctx.signal, 'Open admin routes check aborted.');
      const safePath = sanitizeForTerminal(target.urlPath);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Open admin routes check aborted.');
        if (res.status >= 200 && res.status < 300) {
          exposed.push({
            method: target.method,
            urlPath: safePath,
            status: res.status,
            bodyChars: res.bodyText.length,
          });
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${target.method} ${safePath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (exposed.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Found ${exposed.length} admin route(s) returning 2xx without authentication.`,
        evidence: exposed
          .map((item) => `${item.method} ${item.urlPath} -> HTTP ${item.status} (${item.bodyChars} chars)`)
          .join('; '),
        affectedTarget: exposed.map((item) => `${item.method} ${item.urlPath}`).join(', '),
        fixHint:
          'Enforce server-side session and admin role verification on every admin page and API handler, returning 401/403 or redirecting unauthenticated users.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${probeErrors.length} of ${targets.length} discovered admin route(s).`,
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
      evidence: `Probed ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
