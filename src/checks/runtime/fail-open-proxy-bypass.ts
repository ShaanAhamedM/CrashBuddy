import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  buildBypassHeaderList,
  extractProxyMatcherPaths,
  type BypassHeaderCandidate,
} from './proxy-header-parser.js';

const CHECK_ID = 'auth/fail-open-proxy-bypass';

const BLOCKED_STATUSES = new Set([401, 403, 301, 302, 303, 307, 308]);

interface CandidateRoute {
  readonly urlPath: string;
  readonly isGetCapable: boolean;
}

interface ProtectedRoute extends CandidateRoute {
  readonly baselineStatus: number;
}

function collectCandidates(
  ctx: CheckContext,
  matcherPaths: readonly string[],
): readonly CandidateRoute[] {
  const byPath = new Map<string, CandidateRoute>();

  const add = (rawPath: string, isGetCapable: boolean): void => {
    if (isRouteIgnored(rawPath, ctx.ignoredRoutes)) {
      return;
    }
    const urlPath = materializeRoutePath(rawPath);
    const existing = byPath.get(urlPath);
    if (existing === undefined) {
      byPath.set(urlPath, { urlPath, isGetCapable });
    } else if (isGetCapable && !existing.isGetCapable) {
      byPath.set(urlPath, { urlPath, isGetCapable: true });
    }
  };

  for (const page of ctx.discovery.pageRoutes) {
    add(page.urlPath, true);
  }
  for (const api of ctx.discovery.apiRoutes) {
    const isGetCapable = api.router === 'pages' || api.methods.includes('GET');
    add(api.urlPath, isGetCapable);
  }
  for (const matcherPath of matcherPaths) {
    add(matcherPath, true);
  }

  return Array.from(byPath.values());
}

function isBypassedStatus(route: ProtectedRoute, probedStatus: number): boolean {
  if (probedStatus >= 200 && probedStatus < 300) {
    return true;
  }
  // A non-GET-only API route flipping from proxy 401/403 to Next.js 405 proves the
  // request bypassed the proxy guard and reached the App Router dispatcher.
  return (
    !route.isGetCapable &&
    (route.baselineStatus === 401 || route.baselineStatus === 403) &&
    probedStatus === 405
  );
}

function formatTestedHeaderNames(headers: readonly BypassHeaderCandidate[]): string {
  return Array.from(new Set(headers.map((h) => sanitizeForTerminal(h.name)))).join(', ');
}

/** Tests protected routes for fail-open proxy or middleware header bypasses. */
export const failOpenProxyBypassCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Fail-Open Proxy & Middleware Header Bypass',
  category: 'auth',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const proxyFile = ctx.discovery.proxyFile;
    if (proxyFile === undefined) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No proxy or middleware file detected.',
        evidence: 'Discovery did not find proxy.{ts,js} or middleware.{ts,js}.',
        durationMs: elapsedMs(startedAt),
      };
    }

    throwIfAborted(ctx.signal, 'Fail-open proxy bypass check aborted.');
    const safeProxyFile = sanitizeForTerminal(proxyFile);
    let proxySource: string | undefined;
    let proxyReadNote: string | undefined;
    try {
      proxySource = await readFile(join(ctx.discovery.rootDir, proxyFile), {
        encoding: 'utf8',
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    } catch (error: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      proxyReadNote = `Could not statically inspect ${safeProxyFile}: ${sanitizeForTerminal(detail)}`;
    }

    const bypassHeaders = buildBypassHeaderList(proxySource);
    const matcherPaths = proxySource !== undefined ? extractProxyMatcherPaths(proxySource) : [];
    const candidates = collectCandidates(ctx, matcherPaths);

    const protectedRoutes: ProtectedRoute[] = [];
    const probeErrors: string[] = [];

    for (const candidate of candidates) {
      throwIfAborted(ctx.signal, 'Fail-open proxy bypass check aborted.');
      try {
        const baseline = await probeHttp({
          baseUrl: req.localUrl,
          path: candidate.urlPath,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Fail-open proxy bypass check aborted.');
        if (BLOCKED_STATUSES.has(baseline.status)) {
          protectedRoutes.push({ ...candidate, baselineStatus: baseline.status });
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`GET ${sanitizeForTerminal(candidate.urlPath)}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (protectedRoutes.length === 0) {
      if (probeErrors.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Failed to probe ${probeErrors.length} route(s) behind proxy/middleware due to request errors.`,
          evidence: [...(proxyReadNote !== undefined ? [proxyReadNote] : []), ...probeErrors].join('; '),
          affectedTarget: safeProxyFile,
          fixHint: 'Verify the target server is running and reachable on the configured URL.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `No protected routes blocked unauthenticated GET probes under ${safeProxyFile}.`,
        evidence: [
          ...(proxyReadNote !== undefined ? [proxyReadNote] : []),
          `Checked ${candidates.length} route(s); none returned 401/403/30x unauthenticated.`,
        ].join('; '),
        durationMs: elapsedMs(startedAt),
      };
    }

    const bypasses: string[] = [];
    const affectedRoutes = new Set<string>();
    const bypassedHeaderNames = new Set<string>();

    for (const route of protectedRoutes) {
      for (const header of bypassHeaders) {
        throwIfAborted(ctx.signal, 'Fail-open proxy bypass check aborted.');
        try {
          const probed = await probeHttp({
            baseUrl: req.localUrl,
            path: route.urlPath,
            headers: { [header.name]: header.value },
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          throwIfAborted(ctx.signal, 'Fail-open proxy bypass check aborted.');
          if (isBypassedStatus(route, probed.status)) {
            const safeHeaderName = sanitizeForTerminal(header.name);
            const safeHeaderValue = sanitizeForTerminal(header.value);
            const safeRoute = sanitizeForTerminal(route.urlPath);
            bypasses.push(
              `GET ${safeRoute} flipped from HTTP ${route.baselineStatus} to ${probed.status} with header "${safeHeaderName}: ${safeHeaderValue}"`,
            );
            affectedRoutes.add(safeRoute);
            bypassedHeaderNames.add(safeHeaderName);
          }
        } catch (error: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(
            `GET ${sanitizeForTerminal(route.urlPath)} (${sanitizeForTerminal(header.name)}): ${sanitizeForTerminal(detail)}`,
          );
        }
      }
    }

    if (bypasses.length > 0) {
      const headerList = Array.from(bypassedHeaderNames).join(', ');
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Proxy guard in ${safeProxyFile} is bypassable via spoofable request headers.`,
        evidence: bypasses.join('; '),
        affectedTarget: `${Array.from(affectedRoutes).join(', ')} (${safeProxyFile})`,
        fixHint: `Remove trust in client-supplied bypass headers (${headerList}) and enforce signed auth verification inside route handlers and Server Components too.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Proxy bypass verification encountered ${probeErrors.length} probe error(s).`,
        evidence: [...(proxyReadNote !== undefined ? [proxyReadNote] : []), ...probeErrors].join('; '),
        affectedTarget: safeProxyFile,
        fixHint: 'Verify the target server stayed healthy during header bypass probes and re-run.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Tested ${protectedRoutes.length} protected route(s) against spoofable proxy headers without bypass.`,
      evidence: [
        ...(proxyReadNote !== undefined ? [proxyReadNote] : []),
        `Checked ${protectedRoutes.map((r) => sanitizeForTerminal(r.urlPath)).join(', ')} with ${formatTestedHeaderNames(bypassHeaders)}.`,
      ].join('; '),
      durationMs: elapsedMs(startedAt),
    };
  },
};
