import { redactHeaderSummary, redactRouteForDisplay } from '../../core/auth-config.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl, type HttpProbeResponse } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

interface CacheControlDirectives {
  readonly map: ReadonlyMap<string, string | undefined>;
}

interface SafeProbeOutcome {
  readonly response?: HttpProbeResponse;
  readonly errorDetail?: string;
}

async function probeGetSafely(
  baseUrl: string,
  path: string,
  headers?: Readonly<Record<string, string>>,
): Promise<SafeProbeOutcome> {
  try {
    const response = await probeHttp({
      baseUrl,
      path,
      method: 'GET',
      ...(headers !== undefined ? { headers } : {}),
    });
    return { response };
  } catch (probeError: unknown) {
    const rawMsg = probeError instanceof Error ? probeError.message : String(probeError);
    return {
      errorDetail: `${redactRouteForDisplay(path)}: ${sanitizeForTerminal(rawMsg)}`,
    };
  }
}

function parseCacheControl(rawHeader: string | undefined): CacheControlDirectives {
  const map = new Map<string, string | undefined>();
  if (rawHeader === undefined || rawHeader.trim() === '') {
    return { map };
  }

  for (const segment of rawHeader.split(',')) {
    const trimmed = segment.trim();
    if (trimmed === '') {
      continue;
    }
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) {
      map.set(trimmed.toLowerCase(), undefined);
    } else {
      const name = trimmed.slice(0, eqIdx).trim().toLowerCase();
      const val = trimmed.slice(eqIdx + 1).trim().replace(/^"|"$/g, '');
      map.set(name, val);
    }
  }

  return { map };
}

function parseNonNegativeSeconds(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined || !/^\d+$/.test(rawValue)) {
    return undefined;
  }
  const parsed = Number.parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseVaryHeaderTokens(rawVary: string | undefined): ReadonlySet<string> {
  const tokens = new Set<string>();
  if (rawVary === undefined) {
    return tokens;
  }
  for (const item of rawVary.split(',')) {
    const normalized = item.trim().toLowerCase();
    if (normalized !== '') {
      tokens.add(normalized);
    }
  }
  return tokens;
}

function selectAuthenticatedApiRoutes(ctx: CheckContext): readonly string[] {
  const routes: string[] = [];
  const seen = new Set<string>();

  const addIfEligible = (rawPath: string): void => {
    const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    if (
      normalized.includes('[') ||
      isRouteIgnored(normalized, ctx.ignoredRoutes) ||
      seen.has(normalized)
    ) {
      return;
    }
    seen.add(normalized);
    routes.push(normalized);
  };

  for (const owned of ctx.auth?.userA?.ownedRoutes ?? []) {
    addIfEligible(owned);
  }

  if (ctx.discovery.apiRoutes.length > 0) {
    for (const apiRoute of ctx.discovery.apiRoutes) {
      const supportsGet =
        apiRoute.methods.includes('GET') ||
        (apiRoute.router === 'pages' && apiRoute.methods.length === 0);
      if (supportsGet) {
        addIfEligible(apiRoute.urlPath);
      }
    }
  } else {
    for (const route of ctx.discoveredRoutes) {
      if (route === '/api' || route.startsWith('/api/')) {
        addIfEligible(route);
      }
    }
  }

  return routes;
}

export const privateCacheHeadersCheck: CheckPlugin = {
  id: 'auth/private-cache-headers',
  name: 'Authenticated Response Cache-Control Check',
  category: 'auth',

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireLocalUrl(ctx, 'auth/private-cache-headers', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const userA = ctx.auth?.userA;
    if (userA === undefined || Object.keys(userA.headers).length === 0) {
      return {
        id: 'auth/private-cache-headers',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped authenticated cache-header check (userA auth headers not configured).',
        evidence: 'Provide --auth-config <path> or --user-a-header to enable private cache-header checks.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const candidateRoutes = selectAuthenticatedApiRoutes(ctx);
    if (candidateRoutes.length === 0) {
      return {
        id: 'auth/private-cache-headers',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped authenticated cache-header check (no non-dynamic GET API routes discovered).',
        evidence: 'Provide --owned-route /api/<resource> or verify API route discovery.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const headerSummaryA = redactHeaderSummary(userA.headers);
    const authHeaderNamesLower = Array.from(
      new Set(Object.keys(userA.headers).map((name) => name.trim().toLowerCase()).filter(Boolean)),
    );
    const explicitOwnedSet = new Set(
      (userA.ownedRoutes ?? []).map((ownedRoute) =>
        ownedRoute.startsWith('/') ? ownedRoute : `/${ownedRoute}`,
      ),
    );

    const highIssues: string[] = [];
    const mediumIssues: string[] = [];
    const affectedRoutes = new Set<string>();
    const verifiedRoutes: string[] = [];
    const probeFailures: string[] = [];

    for (const route of candidateRoutes) {
      const isExplicitOwned = explicitOwnedSet.has(route);
      const [outcomeA, outcomeAnon] = isExplicitOwned
        ? [await probeGetSafely(requirement.localUrl, route, userA.headers), undefined]
        : await Promise.all([
            probeGetSafely(requirement.localUrl, route, userA.headers),
            probeGetSafely(requirement.localUrl, route),
          ]);

      if (outcomeA.errorDetail !== undefined) {
        probeFailures.push(outcomeA.errorDetail);
        continue;
      }
      const resp = outcomeA.response;
      if (resp === undefined || resp.status < 200 || resp.status >= 300) {
        continue;
      }

      const rawCacheControl = resp.headers['cache-control'];
      const rawVary = resp.headers['vary'];
      const directives = parseCacheControl(rawCacheControl).map;
      const varyTokens = parseVaryHeaderTokens(rawVary);

      if (!isExplicitOwned && outcomeAnon?.response !== undefined) {
        const respAnon = outcomeAnon.response;
        const variesByAuth =
          varyTokens.has('*') ||
          varyTokens.has('cookie') ||
          varyTokens.has('authorization') ||
          authHeaderNamesLower.some((name) => varyTokens.has(name));

        if (
          respAnon.status >= 200 &&
          respAnon.status < 300 &&
          resp.bodyText === respAnon.bodyText &&
          resp.headers['set-cookie'] === undefined &&
          !variesByAuth
        ) {
          continue;
        }
      }

      verifiedRoutes.push(route);

      const hasPublic = directives.has('public');
      const hasPrivate = directives.has('private');
      const hasNoStore = directives.has('no-store');
      const sMaxAgeSeconds = parseNonNegativeSeconds(directives.get('s-maxage'));
      const hasPositiveSMaxAge =
        directives.has('s-maxage') && (sMaxAgeSeconds === undefined || sMaxAgeSeconds > 0);
      const maxAgeSeconds = parseNonNegativeSeconds(directives.get('max-age'));
      const hasPositiveCaching =
        (maxAgeSeconds !== undefined && maxAgeSeconds > 0) ||
        directives.has('immutable') ||
        directives.has('stale-while-revalidate');

      const safeRoute = redactRouteForDisplay(route);
      const cacheDesc =
        rawCacheControl !== undefined ? sanitizeForTerminal(rawCacheControl) : '[missing]';
      const varyDesc = rawVary !== undefined ? sanitizeForTerminal(rawVary) : '[missing]';

      if (
        hasPublic ||
        (hasPositiveSMaxAge && !hasNoStore) ||
        (hasPositiveCaching && !hasPrivate && !hasNoStore)
      ) {
        affectedRoutes.add(safeRoute);
        highIssues.push(
          `${safeRoute}: HTTP ${String(resp.status)} allows shared/CDN caching on authenticated response (Cache-Control: ${cacheDesc}; authHeaders=[${headerSummaryA}])`,
        );
        continue;
      }

      if (!hasPrivate && !hasNoStore) {
        affectedRoutes.add(safeRoute);
        mediumIssues.push(
          `${safeRoute}: HTTP ${String(resp.status)} omits both "private" and "no-store" in Cache-Control (Cache-Control: ${cacheDesc}; authHeaders=[${headerSummaryA}])`,
        );
        continue;
      }

      if (!hasNoStore && hasPositiveCaching && !varyTokens.has('*')) {
        const missingVaryHeaders = authHeaderNamesLower.filter((name) => !varyTokens.has(name));
        if (missingVaryHeaders.length > 0) {
          affectedRoutes.add(safeRoute);
          mediumIssues.push(
            `${safeRoute}: HTTP ${String(resp.status)} allows private caching (Cache-Control: ${cacheDesc}) without Vary covering auth header(s) [${missingVaryHeaders.map((h) => sanitizeForTerminal(h)).join(', ')}] (Vary: ${varyDesc})`,
          );
        }
      }
    }

    const combined = [...highIssues, ...mediumIssues];
    if (combined.length > 0) {
      return {
        id: 'auth/private-cache-headers',
        passed: false,
        severity: highIssues.length > 0 ? 'high' : 'medium',
        summary: `Found ${String(combined.length)} unsafe Cache-Control/Vary configuration(s) across ${String(affectedRoutes.size)} authenticated route(s).`,
        evidence: combined.slice(0, 20).join('\n'),
        affectedTarget: Array.from(affectedRoutes).join(', '),
        fixHint:
          'Explicitly set "Cache-Control: private, no-store, max-age=0" on authenticated API responses (e.g., NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } }) or next.config headers) and list auth headers such as Authorization or Cookie in Vary when caching applies.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (verifiedRoutes.length === 0) {
      const failureSuffix =
        probeFailures.length > 0 ? ` Probe errors: ${probeFailures.slice(0, 3).join('; ')}.` : '';
      return {
        id: 'auth/private-cache-headers',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped authenticated cache-header check (0 of ${String(candidateRoutes.length)} GET route(s) returned auth-specific 2xx responses for userA).`,
        evidence: `Checked with userA headers [${headerSummaryA}]: ${candidateRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}.${failureSuffix}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: 'auth/private-cache-headers',
      passed: true,
      severity: 'info',
      summary: `Verified ${String(verifiedRoutes.length)} authenticated GET route(s) enforce non-shared private/no-store Cache-Control headers.`,
      evidence: `Verified routes (userA [${headerSummaryA}]): ${verifiedRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
