import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'config/cookie-flags';
const MAX_OTHER_ROUTES = 8;
const MAX_LISTED_FINDINGS = 10;
const AUTH_COOKIE_NAME_RE = /sess|sid|auth|token|jwt|login|csrf|remember/i;
const CSRF_COOKIE_NAME_RE = /csrf/i;

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

interface ParsedCookieFlags {
  readonly name: string;
  readonly hasHttpOnly: boolean;
  readonly hasSecure: boolean;
  readonly sameSite: string | undefined;
}

interface CookieFinding {
  readonly path: string;
  readonly cookieName: string;
  readonly issue: string;
  readonly severity: CheckSeverity;
}

function collectProbeRoutes(ctx: CheckContext): readonly string[] {
  const seen = new Set<string>();
  const routes: string[] = [];

  if (!isRouteIgnored('/', ctx.ignoredRoutes)) {
    seen.add('/');
    routes.push('/');
  }

  let otherCount = 0;
  for (const rawRoute of ctx.discoveredRoutes) {
    if (otherCount >= MAX_OTHER_ROUTES) {
      break;
    }
    if (isRouteIgnored(rawRoute, ctx.ignoredRoutes)) {
      continue;
    }
    const materialized = materializeRoutePath(rawRoute);
    if (seen.has(materialized)) {
      continue;
    }
    seen.add(materialized);
    routes.push(materialized);
    otherCount += 1;
  }

  return routes;
}

/** Parses a single Set-Cookie header into its cookie name and security flags, discarding the value. */
export function parseSetCookieHeader(rawHeader: string): ParsedCookieFlags | undefined {
  const segments = rawHeader.split(';');
  const firstSegment = segments[0];
  if (firstSegment === undefined) {
    return undefined;
  }
  const eqIndex = firstSegment.indexOf('=');
  if (eqIndex <= 0) {
    return undefined;
  }
  const name = firstSegment.slice(0, eqIndex).trim();
  if (name === '') {
    return undefined;
  }

  let hasHttpOnly = false;
  let hasSecure = false;
  let sameSite: string | undefined;

  for (const rawAttr of segments.slice(1)) {
    const trimmed = rawAttr.trim();
    if (trimmed === '') {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (lower === 'httponly') {
      hasHttpOnly = true;
    } else if (lower === 'secure') {
      hasSecure = true;
    } else if (lower.startsWith('samesite=')) {
      const value = lower.slice('samesite='.length).trim();
      if (value !== '') {
        sameSite = value;
      }
    }
  }

  return { name, hasHttpOnly, hasSecure, sameSite };
}

/** Evaluates a parsed Set-Cookie header for missing security flags on session/auth cookies. */
export function evaluateCookie(
  cookie: ParsedCookieFlags,
  safePath: string,
  isHttps: boolean,
): readonly CookieFinding[] {
  if (!AUTH_COOKIE_NAME_RE.test(cookie.name)) {
    return [];
  }

  const safeName = sanitizeForTerminal(cookie.name);
  const findings: CookieFinding[] = [];

  // A CSRF cookie is meant to be read by the page's own JavaScript (double-submit pattern), so a
  // missing HttpOnly flag on it is expected and not reported.
  if (!cookie.hasHttpOnly && !CSRF_COOKIE_NAME_RE.test(cookie.name)) {
    findings.push({
      path: safePath,
      cookieName: safeName,
      issue: 'missing HttpOnly',
      severity: 'medium',
    });
  }

  if (cookie.sameSite === 'none' && !cookie.hasSecure) {
    findings.push({
      path: safePath,
      cookieName: safeName,
      issue: 'SameSite=None without Secure',
      severity: 'medium',
    });
  } else if (isHttps && !cookie.hasSecure) {
    findings.push({
      path: safePath,
      cookieName: safeName,
      issue: 'missing Secure',
      severity: 'medium',
    });
  }

  if (cookie.sameSite === undefined) {
    findings.push({
      path: safePath,
      cookieName: safeName,
      issue: 'missing SameSite',
      severity: 'low',
    });
  }

  return findings;
}

function capList(items: readonly string[]): string {
  if (items.length <= MAX_LISTED_FINDINGS) {
    return items.join('; ');
  }
  const shown = items.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join('; ')}; +${String(items.length - MAX_LISTED_FINDINGS)} more`;
}

function capUniquePaths(paths: readonly string[]): string {
  const unique = Array.from(new Set(paths));
  if (unique.length <= MAX_LISTED_FINDINGS) {
    return unique.join(', ');
  }
  const shown = unique.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join(', ')}, +${String(unique.length - MAX_LISTED_FINDINGS)} more`;
}

function highestSeverity(findings: readonly CookieFinding[]): CheckSeverity {
  let highest: CheckSeverity = 'info';
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[highest]) {
      highest = finding.severity;
    }
  }
  return highest;
}

/** Inspects Set-Cookie headers on `/` and discovered routes for missing HttpOnly, Secure, and SameSite flags. */
export const cookieFlagsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Session & Auth Cookie Security Flags',
  category: 'config',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const routes = collectProbeRoutes(ctx);
    if (routes.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No routes selected to inspect Set-Cookie security flags.',
        evidence: 'All candidate routes were excluded by --ignore-routes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const isHttps = req.localUrl.toLowerCase().startsWith('https:');
    const findings: CookieFinding[] = [];
    const seenFindingKeys = new Set<string>();
    const probeErrors: string[] = [];
    let totalCookiesObserved = 0;

    for (const routePath of routes) {
      throwIfAborted(ctx.signal, 'Cookie flags check aborted.');
      const safePath = sanitizeForTerminal(routePath);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: routePath,
          method: 'GET',
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Cookie flags check aborted.');

        for (const rawHeader of res.setCookies ?? []) {
          const parsed = parseSetCookieHeader(rawHeader);
          if (parsed === undefined) {
            continue;
          }
          totalCookiesObserved += 1;
          for (const finding of evaluateCookie(parsed, safePath, isHttps)) {
            // One report per cookie and problem, on the first page where it was seen.
            const key = `${finding.cookieName}|${finding.issue}`;
            if (!seenFindingKeys.has(key)) {
              seenFindingKeys.add(key);
              findings.push(finding);
            }
          }
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${safePath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (findings.length > 0) {
      const evidenceItems = findings.map(
        (f) => `cookie "${f.cookieName}" on ${f.path} (${f.issue})`,
      );
      return {
        id: CHECK_ID,
        passed: false,
        severity: highestSeverity(findings),
        summary: `Found ${String(findings.length)} insecure cookie flag issue(s) on session/auth cookies.`,
        evidence: capList(evidenceItems),
        affectedTarget: capUniquePaths(findings.map((f) => f.path)),
        fixHint:
          'Set HttpOnly, SameSite=Lax (or Strict; if SameSite=None is required, also set Secure), and Secure over HTTPS on all session, auth, and token cookies in your framework or session middleware (for example Express cookie options, Django SESSION_COOKIE_* settings, or Laravel session config).',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${String(probeErrors.length)} of ${String(routes.length)} route(s) for cookie flags.`,
        evidence: capList(probeErrors),
        fixHint: 'Verify the target server is reachable on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (totalCookiesObserved === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No Set-Cookie headers were returned on the probed routes.',
        evidence: `Probed ${String(routes.length)} route(s); no cookies were set at all.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: 'All observed session/auth cookies have safe security flags.',
      evidence: `Inspected ${String(totalCookiesObserved)} Set-Cookie header(s) across ${String(routes.length)} route(s).`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
