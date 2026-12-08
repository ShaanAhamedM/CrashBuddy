import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  normalizeOwnedRoutePath,
  redactAuthSecretsFromText,
  redactHeaderSummary,
  redactRouteForDisplay,
} from '../../core/auth-config.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { AuthConfig } from '../../types/auth.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl, type HttpProbeResponse } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { areEquivalentResponses } from './resource-matcher.js';

const CDN_CACHE_OVERRIDE_HEADERS = [
  'vercel-cdn-cache-control',
  'cdn-cache-control',
  'surrogate-control',
] as const;

export interface ParsedCacheDirective {
  readonly name: string;
  /** Unquoted directive value, or undefined when the directive had no `=` parameter. */
  readonly value: string | undefined;
}

export interface ParsedCacheControl {
  readonly directives: readonly ParsedCacheDirective[];
  /** True only when `public` appears as a directive. */
  readonly hasPublic: boolean;
  /** True ONLY for unqualified `private` (RFC 9111 §5.2.2.7: `private="field"` does NOT prevent shared body caching). */
  readonly hasUnqualifiedPrivate: boolean;
  /** True when `no-store` is present. */
  readonly hasNoStore: boolean;
  /** True when `s-maxage` is present with a positive or unparseable value. */
  readonly hasPositiveSMaxAge: boolean;
  /** True when `max-age > 0`, `immutable`, or `stale-while-revalidate` (> 0 or unqualified) is present. */
  readonly hasPositiveCaching: boolean;
}

interface SafeProbeOutcome {
  readonly response?: HttpProbeResponse;
  readonly errorDetail?: string;
}

async function probeGetSafely(
  baseUrl: string,
  path: string,
  auth: AuthConfig | undefined,
  headers?: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<SafeProbeOutcome> {
  throwIfAborted(signal, 'Private cache headers check aborted.');
  try {
    const response = await probeHttp({
      baseUrl,
      path,
      method: 'GET',
      ...(headers !== undefined ? { headers } : {}),
      ...(signal !== undefined ? { signal } : {}),
    });
    return { response };
  } catch (probeError: unknown) {
    if (isSignalAborted(signal)) {
      throw probeError;
    }
    const rawMsg = probeError instanceof Error ? probeError.message : String(probeError);
    return {
      errorDetail: `${redactRouteForDisplay(path)}: ${redactAuthSecretsFromText(rawMsg, auth)}`,
    };
  }
}

function splitHeaderOnUnquotedCommas(rawHeader: string): readonly string[] {
  const segments: string[] = [];
  let start = 0;
  let inQuotes = false;

  for (let i = 0; i < rawHeader.length; i += 1) {
    const ch = rawHeader.charAt(i);
    if (inQuotes) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      segments.push(rawHeader.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(rawHeader.slice(start));
  return segments;
}

function unquoteDirectiveValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

function parseNonNegativeSeconds(rawValue: string | undefined): number | undefined {
  if (rawValue === undefined || !/^\d+$/.test(rawValue)) {
    return undefined;
  }
  const parsed = Number.parseInt(rawValue, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Parses an HTTP Cache-Control / CDN-Cache-Control header per RFC 9111, respecting quoted strings
 * containing commas, case-insensitivity, duplicate directives, and qualified `private="field"`.
 */
export function parseCacheControl(rawHeader: string | undefined): ParsedCacheControl {
  const directives: ParsedCacheDirective[] = [];
  if (rawHeader !== undefined && rawHeader.trim() !== '') {
    for (const segment of splitHeaderOnUnquotedCommas(rawHeader)) {
      const trimmed = segment.trim();
      if (trimmed === '') {
        continue;
      }
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx === -1) {
        directives.push({ name: trimmed.toLowerCase(), value: undefined });
      } else {
        const name = trimmed.slice(0, eqIdx).trim().toLowerCase();
        const value = unquoteDirectiveValue(trimmed.slice(eqIdx + 1));
        if (name !== '') {
          directives.push({ name, value });
        }
      }
    }
  }

  let hasPublic = false;
  let hasUnqualifiedPrivate = false;
  let hasNoStore = false;
  let hasPositiveSMaxAge = false;
  let hasPositiveCaching = false;

  for (const directive of directives) {
    if (directive.name === 'public') {
      hasPublic = true;
    } else if (directive.name === 'private' && directive.value === undefined) {
      hasUnqualifiedPrivate = true;
    } else if (directive.name === 'no-store') {
      hasNoStore = true;
    } else if (directive.name === 's-maxage') {
      const seconds = parseNonNegativeSeconds(directive.value);
      if (seconds === undefined || seconds > 0) {
        hasPositiveSMaxAge = true;
      }
    } else if (directive.name === 'max-age') {
      const seconds = parseNonNegativeSeconds(directive.value);
      if (seconds !== undefined && seconds > 0) {
        hasPositiveCaching = true;
      }
    } else if (directive.name === 'immutable') {
      hasPositiveCaching = true;
    } else if (directive.name === 'stale-while-revalidate') {
      const seconds = parseNonNegativeSeconds(directive.value);
      if (seconds === undefined || seconds > 0) {
        hasPositiveCaching = true;
      }
    }
  }

  return {
    directives,
    hasPublic,
    hasUnqualifiedPrivate,
    hasNoStore,
    hasPositiveSMaxAge,
    hasPositiveCaching,
  };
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

function selectAuthenticatedApiRoutes(
  ctx: CheckContext,
  invalidOwnedRouteErrors: string[],
): { readonly routes: readonly string[]; readonly explicitOwnedSet: ReadonlySet<string> } {
  const routes: string[] = [];
  const seen = new Set<string>();
  const explicitOwnedSet = new Set<string>();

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

  for (const rawOwned of ctx.auth?.userA?.ownedRoutes ?? []) {
    try {
      const normalized = normalizeOwnedRoutePath(rawOwned);
      explicitOwnedSet.add(normalized);
      addIfEligible(normalized);
    } catch (validationError: unknown) {
      const detail =
        validationError instanceof Error ? validationError.message : String(validationError);
      invalidOwnedRouteErrors.push(redactAuthSecretsFromText(detail, ctx.auth));
    }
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

  return { routes, explicitOwnedSet };
}

function findUnsafeCdnOverrideHeader(
  headers: Readonly<Record<string, string>>,
): { readonly headerName: string; readonly rawValue: string } | undefined {
  for (const headerName of CDN_CACHE_OVERRIDE_HEADERS) {
    const rawValue = headers[headerName];
    if (rawValue === undefined || rawValue.trim() === '') {
      continue;
    }
    const parsed = parseCacheControl(rawValue);
    if (
      parsed.hasPublic ||
      (parsed.hasPositiveSMaxAge && !parsed.hasNoStore) ||
      (parsed.hasPositiveCaching && !parsed.hasUnqualifiedPrivate && !parsed.hasNoStore)
    ) {
      return { headerName, rawValue };
    }
  }
  return undefined;
}

export const privateCacheHeadersCheck: CheckPlugin = {
  id: 'auth/private-cache-headers',
  name: 'Authenticated Response Cache-Control Check',
  category: 'auth',
  requiresServer: true,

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

    const invalidOwnedRouteErrors: string[] = [];
    const { routes: candidateRoutes, explicitOwnedSet } = selectAuthenticatedApiRoutes(
      ctx,
      invalidOwnedRouteErrors,
    );

    if (candidateRoutes.length === 0) {
      if (invalidOwnedRouteErrors.length > 0) {
        return {
          id: 'auth/private-cache-headers',
          passed: false,
          severity: 'high',
          summary: 'Invalid owned route(s) configured for authenticated cache-header check.',
          evidence: invalidOwnedRouteErrors.join('; '),
          fixHint: 'Provide valid same-origin relative GET route paths without traversal or wildcards.',
          durationMs: elapsedMs(startedAt),
        };
      }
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

    const highIssues: string[] = [];
    const mediumIssues: string[] = [];
    const affectedRoutes = new Set<string>();
    const verifiedRoutes: string[] = [];
    const probeFailures: string[] = [...invalidOwnedRouteErrors];

    for (const route of candidateRoutes) {
      throwIfAborted(ctx.signal, 'Private cache headers check aborted.');
      const isExplicitOwned = explicitOwnedSet.has(route);
      const [outcomeA, outcomeAnon] = isExplicitOwned
        ? [
            await probeGetSafely(requirement.localUrl, route, ctx.auth, userA.headers, ctx.signal),
            undefined,
          ]
        : await Promise.all([
            probeGetSafely(requirement.localUrl, route, ctx.auth, userA.headers, ctx.signal),
            probeGetSafely(requirement.localUrl, route, ctx.auth, undefined, ctx.signal),
          ]);
      throwIfAborted(ctx.signal, 'Private cache headers check aborted.');

      if (outcomeA.errorDetail !== undefined) {
        probeFailures.push(outcomeA.errorDetail);
        continue;
      }
      if (outcomeAnon?.errorDetail !== undefined) {
        probeFailures.push(`unauthenticated ${outcomeAnon.errorDetail}`);
      }
      const resp = outcomeA.response;
      if (resp === undefined || resp.status < 200 || resp.status >= 300) {
        continue;
      }

      const rawCacheControl = resp.headers['cache-control'];
      const rawVary = resp.headers['vary'];
      const parsedCache = parseCacheControl(rawCacheControl);
      const varyTokens = parseVaryHeaderTokens(rawVary);

      if (!isExplicitOwned && outcomeAnon?.response !== undefined) {
        const respAnon = outcomeAnon.response;
        const variesByAuth =
          varyTokens.has('*') ||
          varyTokens.has('cookie') ||
          varyTokens.has('authorization') ||
          authHeaderNamesLower.some((name) => varyTokens.has(name));

        // Use volatile-field-aware comparison so public endpoints with dynamic timestamps/requestIds
        // are recognized as public and not falsely flagged.
        if (
          respAnon.status >= 200 &&
          respAnon.status < 300 &&
          areEquivalentResponses(resp.bodyText, respAnon.bodyText) &&
          resp.headers['set-cookie'] === undefined &&
          !variesByAuth
        ) {
          continue;
        }
      }

      verifiedRoutes.push(route);

      const safeRoute = redactRouteForDisplay(route);
      const cacheDesc =
        rawCacheControl !== undefined
          ? redactAuthSecretsFromText(rawCacheControl, ctx.auth)
          : '[missing]';
      const varyDesc =
        rawVary !== undefined ? redactAuthSecretsFromText(rawVary, ctx.auth) : '[missing]';

      const unsafeCdnHeader = findUnsafeCdnOverrideHeader(resp.headers);
      if (unsafeCdnHeader !== undefined) {
        affectedRoutes.add(safeRoute);
        highIssues.push(
          `${safeRoute}: HTTP ${String(resp.status)} allows shared/CDN caching via ${unsafeCdnHeader.headerName}: ${redactAuthSecretsFromText(unsafeCdnHeader.rawValue, ctx.auth)} on authenticated response (authHeaders=[${headerSummaryA}])`,
        );
        continue;
      }

      if (
        parsedCache.hasPublic ||
        (parsedCache.hasPositiveSMaxAge && !parsedCache.hasNoStore) ||
        (parsedCache.hasPositiveCaching &&
          !parsedCache.hasUnqualifiedPrivate &&
          !parsedCache.hasNoStore)
      ) {
        affectedRoutes.add(safeRoute);
        highIssues.push(
          `${safeRoute}: HTTP ${String(resp.status)} allows shared/CDN caching on authenticated response (Cache-Control: ${cacheDesc}; authHeaders=[${headerSummaryA}])`,
        );
        continue;
      }

      if (!parsedCache.hasUnqualifiedPrivate && !parsedCache.hasNoStore) {
        affectedRoutes.add(safeRoute);
        mediumIssues.push(
          `${safeRoute}: HTTP ${String(resp.status)} omits both unqualified "private" and "no-store" in Cache-Control (Cache-Control: ${cacheDesc}; authHeaders=[${headerSummaryA}])`,
        );
        continue;
      }

      if (!parsedCache.hasNoStore && parsedCache.hasPositiveCaching && !varyTokens.has('*')) {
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
      const evidenceLines = [
        ...combined.slice(0, 20),
        ...(probeFailures.length > 0 ? [`Probe errors: ${probeFailures.slice(0, 5).join('; ')}`] : []),
      ];
      return {
        id: 'auth/private-cache-headers',
        passed: false,
        severity: highIssues.length > 0 ? 'high' : 'medium',
        summary: `Found ${String(combined.length)} unsafe Cache-Control/Vary configuration(s) across ${String(affectedRoutes.size)} authenticated route(s).`,
        evidence: evidenceLines.join('\n'),
        affectedTarget: Array.from(affectedRoutes).join(', '),
        fixHint:
          'Explicitly set "Cache-Control: private, no-store, max-age=0" on authenticated API responses (avoiding CDN-Cache-Control/Vercel-CDN-Cache-Control shared overrides) and list auth headers such as Authorization or Cookie in Vary when caching applies.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeFailures.length > 0) {
      return {
        id: 'auth/private-cache-headers',
        passed: false,
        severity: 'high',
        summary: `Authenticated cache-header check encountered ${String(probeFailures.length)} probe error(s).`,
        evidence: probeFailures.slice(0, 10).join('; '),
        fixHint: 'Verify the target server remained reachable and all owned route paths are valid.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (verifiedRoutes.length === 0) {
      return {
        id: 'auth/private-cache-headers',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped authenticated cache-header check (0 of ${String(candidateRoutes.length)} GET route(s) returned auth-specific 2xx responses for userA).`,
        evidence: `Checked with userA headers [${headerSummaryA}]: ${candidateRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}.`,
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
