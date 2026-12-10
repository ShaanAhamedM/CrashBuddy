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

const HTML_TAG_RE = /<(?:!doctype\s+html|html|head|body|main|section|div|form|input|h[1-6])\b/i;
const PASSWORD_INPUT_RE = /<input\b[^>]*\btype\s*=\s*["']?password\b/i;
const SIGN_IN_TEXT_RE = /\b(?:sign[\s-]*in|log[\s-]*in|login)\b/i;
const HEADING_BLOCK_RE = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi;
const FORM_BLOCK_RE = /<form\b[^>]*>([\s\S]*?)<\/form>/gi;
const ADMIN_DATA_TABLE_RE = /<table\b[\s\S]*?<(?:th|td)\b/i;
const ADMIN_DATA_CONTENT_RE =
  /\b(?:users?\s+directory|user\s+management|manage\s+users|audit\s+logs?|total\s+users\s*:?\s*\d|active\s+users\s*:?\s*\d|revenue\s*:?\s*[$€£\d]|impersonate\s+user|delete\s+user|ban\s+user|promote\s+to\s+admin)\b|"(?:users|accounts|orders|customers|auditLogs|invoices|members)"\s*:\s*\[|"(?:passwordHash|stripeCustomerId|apiKey|secretKey)"\s*:/i;

type SafeProbeMethod = 'GET' | 'HEAD';

interface ProbeTarget {
  readonly method: SafeProbeMethod;
  readonly urlPath: string;
}

interface AdminTargetCollection {
  readonly targets: readonly ProbeTarget[];
  readonly skippedUnsafe: readonly string[];
}

interface ExposedAdminFinding {
  readonly method: SafeProbeMethod;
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

function selectSafeAdminApiMethod(api: DiscoveredApiRoute): SafeProbeMethod | undefined {
  if (api.router === 'pages' || api.methods.includes('GET')) {
    return 'GET';
  }
  if (api.methods.includes('HEAD')) {
    return 'HEAD';
  }
  return undefined;
}

function hasSignInFormOrHeading(html: string): boolean {
  if (!SIGN_IN_TEXT_RE.test(html)) {
    return false;
  }
  for (const match of html.matchAll(HEADING_BLOCK_RE)) {
    if (SIGN_IN_TEXT_RE.test(match[0])) {
      return true;
    }
  }
  for (const match of html.matchAll(FORM_BLOCK_RE)) {
    if (SIGN_IN_TEXT_RE.test(match[0])) {
      return true;
    }
  }
  return false;
}

function isSoft200SignInHtml(contentType: string | undefined, bodyText: string): boolean {
  const ct = contentType?.toLowerCase() ?? '';
  if (ct.includes('application/json')) {
    return false;
  }
  const trimmed = bodyText.trim();
  const isHtml = ct.includes('text/html')
    ? trimmed.startsWith('<') || HTML_TAG_RE.test(trimmed)
    : trimmed.startsWith('<') && HTML_TAG_RE.test(trimmed);
  if (!isHtml) {
    return false;
  }
  const hasSignInMarker = PASSWORD_INPUT_RE.test(trimmed) || hasSignInFormOrHeading(trimmed);
  if (!hasSignInMarker) {
    return false;
  }
  return !ADMIN_DATA_TABLE_RE.test(trimmed) && !ADMIN_DATA_CONTENT_RE.test(trimmed);
}

function collectAdminTargets(ctx: CheckContext): AdminTargetCollection {
  const seen = new Set<string>();
  const seenSkipped = new Set<string>();
  const targets: ProbeTarget[] = [];
  const skippedUnsafe: string[] = [];

  const add = (method: SafeProbeMethod, rawPath: string): void => {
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
    if (!isAdminRoutePath(api.urlPath) || isRouteIgnored(api.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    const safeMethod = selectSafeAdminApiMethod(api);
    if (safeMethod !== undefined) {
      add(safeMethod, api.urlPath);
      continue;
    }
    const safePath = sanitizeForTerminal(api.urlPath);
    for (const method of api.methods) {
      if (method === 'OPTIONS' || method === 'GET' || method === 'HEAD') {
        continue;
      }
      const entry = `not probed (no safe method): ${method} ${safePath}`;
      if (!seenSkipped.has(entry)) {
        seenSkipped.add(entry);
        skippedUnsafe.push(entry);
      }
    }
  }

  return { targets, skippedUnsafe };
}

/** Probes discovered admin routes without credentials and fails if any responds with 2xx. */
export const openAdminRoutesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unauthenticated Admin Routes',
  category: 'auth',
  requiresServer: true,
  needsApiRoutes: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const { targets, skippedUnsafe } = collectAdminTargets(ctx);
    if (targets.length === 0) {
      if (skippedUnsafe.length > 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No safe GET/HEAD admin routes discovered to probe; non-safe admin API methods were skipped.',
          evidence: skippedUnsafe.join('; '),
          durationMs: elapsedMs(startedAt),
        };
      }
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
    const signInPages: string[] = [];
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
          if (isSoft200SignInHtml(res.headers['content-type'], res.bodyText)) {
            signInPages.push(`${target.method} ${safePath}`);
          } else {
            exposed.push({
              method: target.method,
              urlPath: safePath,
              status: res.status,
              bodyChars: res.bodyText.length,
            });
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

    if (exposed.length > 0) {
      const evidenceParts = [
        ...exposed.map((item) => `${item.method} ${item.urlPath} -> HTTP ${item.status} (${item.bodyChars} chars)`),
        ...skippedUnsafe,
      ];
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Found ${exposed.length} admin route(s) returning 2xx without authentication.`,
        evidence: evidenceParts.join('; '),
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
        evidence: [...probeErrors, ...skippedUnsafe].join('; '),
        fixHint: 'Verify the target server is reachable and responding on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const passEvidenceParts = [
      `Probed ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
      ...(signInPages.length > 0
        ? [`sign-in page served with 200: ${signInPages.join(', ')}`]
        : []),
      ...skippedUnsafe,
    ];

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${targets.length} discovered admin route(s) rejected unauthenticated access.`,
      evidence: passEvidenceParts.join('; '),
      durationMs: elapsedMs(startedAt),
    };
  },
};
