import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  normalizeOwnedRoutePath,
  redactAuthSecretsFromText,
  redactHeaderSummary,
  redactRouteForDisplay,
} from '../../core/auth-config.js';
import type { AuthConfig, AuthIdentity } from '../../types/auth.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl, type HttpProbeResponse } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  compareOwnedResourceLeak,
  extractAutoDiscoveredIds,
  extractAutoDiscoveredItems,
  extractCollectionBaselineLeaves,
  extractOwnedItemUniqueLeaves,
  isMeaningfulOwnedResource,
  type LeakComparisonContext,
} from './resource-matcher.js';

const DYNAMIC_CHILD_GET_ROUTE_RE = /^(\/api\/.+)\/\[([^\].]+)\]$/;
const MAX_IDS_PER_COLLECTION = 3;
const PUBLIC_ID_EXCLUSION_SCAN_LIMIT = 50;

interface IdorFinding {
  readonly route: string;
  readonly vector: 'userB' | 'unauthenticated';
  readonly userAStatus: number;
  readonly challengerStatus: number;
  readonly structuralProof: string;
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
  throwIfAborted(signal, 'Cross-account IDOR check aborted.');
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

function appendUniqueRoute(routes: string[], seen: Set<string>, route: string): void {
  if (!seen.has(route)) {
    seen.add(route);
    routes.push(route);
  }
}

interface CollectionListingSnapshot {
  readonly paramName: string;
  readonly listABody: string;
  readonly listBBody?: string;
  readonly anonLeaves: ReadonlySet<string>;
}

interface DiscoveredOwnedCandidates {
  readonly candidates: readonly string[];
  readonly routeContexts: ReadonlyMap<string, LeakComparisonContext>;
}

function buildRouteComparisonContext(
  snapshot: CollectionListingSnapshot,
  targetItemId: string,
): LeakComparisonContext {
  const userBLeaves = new Set<string>(snapshot.anonLeaves);
  if (snapshot.listBBody !== undefined) {
    for (const leaf of extractCollectionBaselineLeaves(
      snapshot.listBBody,
      snapshot.paramName,
      targetItemId,
    )) {
      userBLeaves.add(leaf);
    }
  }
  // The id of the resource under test is the one thing userB must never be able to open, so it always
  // counts as new information even when the same small value shows up elsewhere (e.g. quantity: 1).
  userBLeaves.delete(targetItemId);
  const userAListingLeaves = extractOwnedItemUniqueLeaves(
    snapshot.listABody,
    snapshot.paramName,
    targetItemId,
    userBLeaves,
  );
  return {
    userBCollectionLeaves: userBLeaves,
    userAListingLeaves,
  };
}

async function discoverCandidateOwnedRoutes(
  ctx: CheckContext,
  localUrl: string,
  userA: AuthIdentity,
  userB: AuthIdentity,
  discoveryErrors: string[],
): Promise<DiscoveredOwnedCandidates> {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const routeContexts = new Map<string, LeakComparisonContext>();
  const collectionSnapshots = new Map<string, CollectionListingSnapshot>();

  for (const rawOwnedRoute of userA.ownedRoutes ?? []) {
    let normalizedOwned: string;
    try {
      normalizedOwned = normalizeOwnedRoutePath(rawOwnedRoute);
    } catch (validationError: unknown) {
      const detail =
        validationError instanceof Error ? validationError.message : String(validationError);
      discoveryErrors.push(redactAuthSecretsFromText(detail, ctx.auth));
      continue;
    }

    if (!isRouteIgnored(normalizedOwned, ctx.ignoredRoutes)) {
      appendUniqueRoute(candidates, seen, normalizedOwned);
    }
  }

  const staticGetApiPaths = new Set<string>();
  for (const apiRoute of ctx.discovery.apiRoutes) {
    throwIfAborted(ctx.signal, 'Cross-account IDOR check aborted.');
    const supportsGet =
      apiRoute.methods.includes('GET') ||
      (apiRoute.router === 'pages' && apiRoute.methods.length === 0);
    if (supportsGet && !apiRoute.urlPath.includes('[')) {
      staticGetApiPaths.add(apiRoute.urlPath);
    }
  }

  for (const apiRoute of ctx.discovery.apiRoutes) {
    throwIfAborted(ctx.signal, 'Cross-account IDOR check aborted.');
    const supportsGet =
      apiRoute.methods.includes('GET') ||
      (apiRoute.router === 'pages' && apiRoute.methods.length === 0);
    if (!supportsGet) {
      continue;
    }

    const match = DYNAMIC_CHILD_GET_ROUTE_RE.exec(apiRoute.urlPath);
    const parentPath = match?.[1];
    const paramName = match?.[2];
    if (parentPath === undefined || paramName === undefined) {
      continue;
    }

    if (
      !staticGetApiPaths.has(parentPath) ||
      isRouteIgnored(apiRoute.urlPath, ctx.ignoredRoutes) ||
      isRouteIgnored(parentPath, ctx.ignoredRoutes)
    ) {
      continue;
    }

    const [listOutcomeA, listOutcomeB, listOutcomeAnon] = await Promise.all([
      probeGetSafely(localUrl, parentPath, ctx.auth, userA.headers, ctx.signal),
      probeGetSafely(localUrl, parentPath, ctx.auth, userB.headers, ctx.signal),
      probeGetSafely(localUrl, parentPath, ctx.auth, undefined, ctx.signal),
    ]);
    throwIfAborted(ctx.signal, 'Cross-account IDOR check aborted.');

    if (listOutcomeA.errorDetail !== undefined) {
      discoveryErrors.push(`userA list discovery ${listOutcomeA.errorDetail}`);
      continue;
    }

    const listResp = listOutcomeA.response;
    if (listResp === undefined || listResp.status < 200 || listResp.status >= 300) {
      continue;
    }

    if (listOutcomeB.errorDetail !== undefined) {
      discoveryErrors.push(`userB list discovery ${listOutcomeB.errorDetail}`);
    }
    if (listOutcomeAnon.errorDetail !== undefined) {
      discoveryErrors.push(`unauthenticated list discovery ${listOutcomeAnon.errorDetail}`);
    }

    const anonResp = listOutcomeAnon.response;
    const anonIs2xx = anonResp !== undefined && anonResp.status >= 200 && anonResp.status < 300;
    const publicIds = anonIs2xx
      ? new Set(
          extractAutoDiscoveredIds(anonResp.bodyText, paramName, PUBLIC_ID_EXCLUSION_SCAN_LIMIT),
        )
      : new Set<string>();

    const userBResp = listOutcomeB.response;
    const userBIs2xx = userBResp !== undefined && userBResp.status >= 200 && userBResp.status < 300;
    const userBIds = userBIs2xx
      ? new Set(
          extractAutoDiscoveredIds(userBResp.bodyText, paramName, PUBLIC_ID_EXCLUSION_SCAN_LIMIT),
        )
      : new Set<string>();

    const snapshot: CollectionListingSnapshot = {
      paramName,
      listABody: listResp.bodyText,
      ...(userBIs2xx ? { listBBody: userBResp.bodyText } : {}),
      anonLeaves: anonIs2xx
        ? extractCollectionBaselineLeaves(anonResp.bodyText, paramName)
        : new Set<string>(),
    };
    collectionSnapshots.set(parentPath, snapshot);

    const discoveredItems = extractAutoDiscoveredItems(
      listResp.bodyText,
      paramName,
      PUBLIC_ID_EXCLUSION_SCAN_LIMIT,
    );

    let addedForCollection = 0;
    for (const item of discoveredItems) {
      // Skip IDs exposed to unauthenticated callers (public catalogs) and ownerless IDs
      // identically listed for both userA and userB (shared authenticated catalogs like /api/plans).
      if (publicIds.has(item.id)) {
        continue;
      }
      if (!item.hasOwnershipHint && userBIds.has(item.id)) {
        continue;
      }
      const materialized = `${parentPath}/${encodeURIComponent(item.id)}`;
      if (!isRouteIgnored(materialized, ctx.ignoredRoutes)) {
        appendUniqueRoute(candidates, seen, materialized);
        routeContexts.set(materialized, buildRouteComparisonContext(snapshot, item.id));
        addedForCollection += 1;
      }
      if (addedForCollection >= MAX_IDS_PER_COLLECTION) {
        break;
      }
    }
  }

  for (const route of candidates) {
    if (routeContexts.has(route)) {
      continue;
    }
    const qIdx = route.indexOf('?');
    const cleanPath = qIdx >= 0 ? route.slice(0, qIdx) : route;
    const slashIdx = cleanPath.lastIndexOf('/');
    if (slashIdx <= 0) {
      continue;
    }
    const parentDir = cleanPath.slice(0, slashIdx);
    const snapshot = collectionSnapshots.get(parentDir);
    if (snapshot !== undefined) {
      const rawSegment = cleanPath.slice(slashIdx + 1);
      let decodedId = rawSegment;
      if (rawSegment.includes('%')) {
        try {
          decodedId = decodeURIComponent(rawSegment);
        } catch (decodeError: unknown) {
          const detail = decodeError instanceof Error ? decodeError.message : String(decodeError);
          discoveryErrors.push(
            `${redactRouteForDisplay(route)}: invalid percent-encoding (${redactAuthSecretsFromText(detail, ctx.auth)})`,
          );
          continue;
        }
      }
      routeContexts.set(route, buildRouteComparisonContext(snapshot, decodedId));
    }
  }

  return { candidates, routeContexts };
}

export const idorCrossAccountCheck: CheckPlugin = {
  id: 'auth/idor-cross-account',
  name: 'Cross-Account IDOR & Object-Level Auth Check',
  category: 'auth',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireLocalUrl(ctx, 'auth/idor-cross-account', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const userA = ctx.auth?.userA;
    const userB = ctx.auth?.userB;
    if (
      userA === undefined ||
      userB === undefined ||
      Object.keys(userA.headers).length === 0 ||
      Object.keys(userB.headers).length === 0
    ) {
      return {
        id: 'auth/idor-cross-account',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped cross-account IDOR check (userA and userB auth headers not both configured).',
        evidence:
          'Provide --auth-config <path> or both --user-a-header and --user-b-header (plus --owned-route if no list endpoint exists).',
        durationMs: elapsedMs(startedAt),
      };
    }

    const discoveryErrors: string[] = [];
    const { candidates: candidateRoutes, routeContexts } = await discoverCandidateOwnedRoutes(
      ctx,
      requirement.localUrl,
      userA,
      userB,
      discoveryErrors,
    );

    if (candidateRoutes.length === 0) {
      if (discoveryErrors.length > 0) {
        return {
          id: 'auth/idor-cross-account',
          passed: false,
          severity: 'high',
          summary: `Cross-account IDOR route discovery encountered ${String(discoveryErrors.length)} error(s).`,
          evidence: discoveryErrors.slice(0, 10).join('; '),
          fixHint:
            'Provide valid same-origin relative GET route paths without traversal or wildcards and verify the target server is reachable.',
          durationMs: elapsedMs(startedAt),
        };
      }
      return {
        id: 'auth/idor-cross-account',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped cross-account IDOR check (no userA owned GET routes configured or auto-discovered).',
        evidence:
          'Pass --owned-route /api/<resource>/<id> or add userA.ownedRoutes in --auth-config.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const headerSummaryA = redactHeaderSummary(userA.headers);
    const headerSummaryB = redactHeaderSummary(userB.headers);
    const findings: IdorFinding[] = [];
    const verifiedRoutes: string[] = [];
    const probeFailures: string[] = [...discoveryErrors];

    for (const route of candidateRoutes) {
      throwIfAborted(ctx.signal, 'Cross-account IDOR check aborted.');
      const outcomeA = await probeGetSafely(
        requirement.localUrl,
        route,
        ctx.auth,
        userA.headers,
        ctx.signal,
      );
      if (outcomeA.errorDetail !== undefined) {
        probeFailures.push(`userA ${outcomeA.errorDetail}`);
        continue;
      }
      const respA = outcomeA.response;
      if (respA === undefined || !isMeaningfulOwnedResource(respA.status, respA.bodyText)) {
        continue;
      }
      verifiedRoutes.push(route);

      const [outcomeB, outcomeAnon] = await Promise.all([
        probeGetSafely(requirement.localUrl, route, ctx.auth, userB.headers, ctx.signal),
        probeGetSafely(requirement.localUrl, route, ctx.auth, undefined, ctx.signal),
      ]);
      throwIfAborted(ctx.signal, 'Cross-account IDOR check aborted.');

      const comparisonContext = routeContexts.get(route);

      if (outcomeB.errorDetail !== undefined) {
        probeFailures.push(`userB ${outcomeB.errorDetail}`);
      } else if (
        outcomeB.response !== undefined &&
        isMeaningfulOwnedResource(outcomeB.response.status, outcomeB.response.bodyText)
      ) {
        const cmp = compareOwnedResourceLeak(
          respA.bodyText,
          outcomeB.response.bodyText,
          comparisonContext,
        );
        if (cmp.leaked) {
          findings.push({
            route,
            vector: 'userB',
            userAStatus: respA.status,
            challengerStatus: outcomeB.response.status,
            structuralProof: cmp.structuralProof,
          });
        }
      }

      if (outcomeAnon.errorDetail !== undefined) {
        probeFailures.push(`unauthenticated ${outcomeAnon.errorDetail}`);
      } else if (
        outcomeAnon.response !== undefined &&
        isMeaningfulOwnedResource(outcomeAnon.response.status, outcomeAnon.response.bodyText)
      ) {
        const cmp = compareOwnedResourceLeak(
          respA.bodyText,
          outcomeAnon.response.bodyText,
          comparisonContext,
        );
        if (cmp.leaked) {
          findings.push({
            route,
            vector: 'unauthenticated',
            userAStatus: respA.status,
            challengerStatus: outcomeAnon.response.status,
            structuralProof: cmp.structuralProof,
          });
        }
      }
    }

    if (findings.length > 0) {
      const affectedRoutes = Array.from(
        new Set(findings.map((item) => redactRouteForDisplay(item.route))),
      );
      const proofLines = findings.slice(0, 20).map((item) => {
        const actor =
          item.vector === 'userB'
            ? `userB [${headerSummaryB}]`
            : 'unauthenticated [no auth headers]';
        const safeProof = redactAuthSecretsFromText(item.structuralProof, ctx.auth);
        return `${redactRouteForDisplay(item.route)}: userA [${headerSummaryA}] HTTP ${String(item.userAStatus)} vs ${actor} HTTP ${String(item.challengerStatus)} -> ${safeProof}`;
      });
      if (probeFailures.length > 0) {
        proofLines.push(`Probe errors: ${probeFailures.slice(0, 5).join('; ')}`);
      }

      return {
        id: 'auth/idor-cross-account',
        passed: false,
        severity: 'critical',
        summary: `Cross-account IDOR detected across ${String(affectedRoutes.length)} owned route(s) (${String(findings.length)} unauthorized read vector(s)).`,
        evidence: proofLines.join('\n'),
        affectedTarget: affectedRoutes.join(', '),
        fixHint:
          'Verify resource ownership against the authenticated server session on every object lookup (e.g., where({ id, userId: session.userId })) and return HTTP 403 or 404 when the caller does not own the record.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeFailures.length > 0) {
      return {
        id: 'auth/idor-cross-account',
        passed: false,
        severity: 'high',
        summary: `Cross-account IDOR verification encountered ${String(probeFailures.length)} probe error(s).`,
        evidence: probeFailures.slice(0, 10).join('; '),
        fixHint: 'Verify the target server remained reachable and all owned route paths are valid.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (verifiedRoutes.length === 0) {
      return {
        id: 'auth/idor-cross-account',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped cross-account IDOR check (0 of ${String(candidateRoutes.length)} candidate route(s) returned 2xx resource data for userA).`,
        evidence: `Probed candidate routes with userA headers [${headerSummaryA}]: ${candidateRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: 'auth/idor-cross-account',
      passed: true,
      severity: 'info',
      summary: `Verified ${String(verifiedRoutes.length)} userA owned route(s) enforced ownership isolation against userB and unauthenticated requests.`,
      evidence: `Verified routes (userA [${headerSummaryA}] vs userB [${headerSummaryB}] & unauthenticated): ${verifiedRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
