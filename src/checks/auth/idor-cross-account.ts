import { redactHeaderSummary, redactRouteForDisplay } from '../../core/auth-config.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { AuthIdentity } from '../../types/auth.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl, type HttpProbeResponse } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  compareOwnedResourceLeak,
  extractAutoDiscoveredIds,
  isMeaningfulOwnedResource,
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

function appendUniqueRoute(routes: string[], seen: Set<string>, route: string): void {
  if (!seen.has(route)) {
    seen.add(route);
    routes.push(route);
  }
}

async function discoverCandidateOwnedRoutes(
  ctx: CheckContext,
  localUrl: string,
  userA: AuthIdentity,
): Promise<readonly string[]> {
  const candidates: string[] = [];
  const seen = new Set<string>();

  for (const ownedRoute of userA.ownedRoutes ?? []) {
    if (!isRouteIgnored(ownedRoute, ctx.ignoredRoutes)) {
      appendUniqueRoute(candidates, seen, ownedRoute);
    }
  }

  const staticGetApiPaths = new Set<string>();
  for (const apiRoute of ctx.discovery.apiRoutes) {
    const supportsGet =
      apiRoute.methods.includes('GET') ||
      (apiRoute.router === 'pages' && apiRoute.methods.length === 0);
    if (supportsGet && !apiRoute.urlPath.includes('[')) {
      staticGetApiPaths.add(apiRoute.urlPath);
    }
  }

  for (const apiRoute of ctx.discovery.apiRoutes) {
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

    const [listOutcomeA, listOutcomeAnon] = await Promise.all([
      probeGetSafely(localUrl, parentPath, userA.headers),
      probeGetSafely(localUrl, parentPath),
    ]);

    const listResp = listOutcomeA.response;
    if (listResp === undefined || listResp.status < 200 || listResp.status >= 300) {
      continue;
    }

    const anonResp = listOutcomeAnon.response;
    const publicIds =
      anonResp !== undefined && anonResp.status >= 200 && anonResp.status < 300
        ? new Set(
            extractAutoDiscoveredIds(anonResp.bodyText, paramName, PUBLIC_ID_EXCLUSION_SCAN_LIMIT),
          )
        : new Set<string>();

    const discoveredIds = extractAutoDiscoveredIds(
      listResp.bodyText,
      paramName,
      PUBLIC_ID_EXCLUSION_SCAN_LIMIT,
    );

    let addedForCollection = 0;
    for (const id of discoveredIds) {
      if (publicIds.has(id)) {
        continue;
      }
      const materialized = `${parentPath}/${encodeURIComponent(id)}`;
      if (!isRouteIgnored(materialized, ctx.ignoredRoutes)) {
        appendUniqueRoute(candidates, seen, materialized);
        addedForCollection += 1;
      }
      if (addedForCollection >= MAX_IDS_PER_COLLECTION) {
        break;
      }
    }
  }

  return candidates;
}

export const idorCrossAccountCheck: CheckPlugin = {
  id: 'auth/idor-cross-account',
  name: 'Cross-Account IDOR & Object-Level Auth Check',
  category: 'auth',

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

    const candidateRoutes = await discoverCandidateOwnedRoutes(ctx, requirement.localUrl, userA);
    if (candidateRoutes.length === 0) {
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
    const probeFailures: string[] = [];

    for (const route of candidateRoutes) {
      const outcomeA = await probeGetSafely(requirement.localUrl, route, userA.headers);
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
        probeGetSafely(requirement.localUrl, route, userB.headers),
        probeGetSafely(requirement.localUrl, route),
      ]);

      if (outcomeB.errorDetail !== undefined) {
        probeFailures.push(`userB ${outcomeB.errorDetail}`);
      } else if (
        outcomeB.response !== undefined &&
        isMeaningfulOwnedResource(outcomeB.response.status, outcomeB.response.bodyText)
      ) {
        const cmp = compareOwnedResourceLeak(respA.bodyText, outcomeB.response.bodyText);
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
        const cmp = compareOwnedResourceLeak(respA.bodyText, outcomeAnon.response.bodyText);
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
        return `${redactRouteForDisplay(item.route)}: userA [${headerSummaryA}] HTTP ${String(item.userAStatus)} vs ${actor} HTTP ${String(item.challengerStatus)} -> ${item.structuralProof}`;
      });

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

    if (verifiedRoutes.length === 0) {
      const failureSuffix =
        probeFailures.length > 0 ? ` Probe errors: ${probeFailures.slice(0, 3).join('; ')}.` : '';
      return {
        id: 'auth/idor-cross-account',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped cross-account IDOR check (0 of ${String(candidateRoutes.length)} candidate route(s) returned 2xx resource data for userA).`,
        evidence: `Probed candidate routes with userA headers [${headerSummaryA}]: ${candidateRoutes.map((r) => redactRouteForDisplay(r)).join(', ')}.${failureSuffix}`,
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
