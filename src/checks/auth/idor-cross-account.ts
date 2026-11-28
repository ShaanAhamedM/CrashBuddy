import { redactHeaderSummary } from '../../core/auth-config.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { AuthIdentity } from '../../types/auth.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  compareOwnedResourceLeak,
  extractAutoDiscoveredIds,
  isMeaningfulOwnedResource,
} from './resource-matcher.js';

const DYNAMIC_CHILD_GET_ROUTE_RE = /^(\/api\/.+)\/\[([^\].]+)\]$/;
const MAX_IDS_PER_COLLECTION = 3;

interface IdorFinding {
  readonly route: string;
  readonly vector: 'userB' | 'unauthenticated';
  readonly userAStatus: number;
  readonly challengerStatus: number;
  readonly structuralProof: string;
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

    const listResp = await probeHttp({
      baseUrl: localUrl,
      path: parentPath,
      method: 'GET',
      headers: userA.headers,
    });

    if (listResp.status < 200 || listResp.status >= 300) {
      continue;
    }

    const discoveredIds = extractAutoDiscoveredIds(
      listResp.bodyText,
      paramName,
      MAX_IDS_PER_COLLECTION,
    );
    for (const id of discoveredIds) {
      const materialized = `${parentPath}/${encodeURIComponent(id)}`;
      if (!isRouteIgnored(materialized, ctx.ignoredRoutes)) {
        appendUniqueRoute(candidates, seen, materialized);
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
    let accessibleRoutes = 0;

    for (const route of candidateRoutes) {
      const respA = await probeHttp({
        baseUrl: requirement.localUrl,
        path: route,
        method: 'GET',
        headers: userA.headers,
      });

      if (!isMeaningfulOwnedResource(respA.status, respA.bodyText)) {
        continue;
      }
      accessibleRoutes += 1;

      const [respB, respAnon] = await Promise.all([
        probeHttp({
          baseUrl: requirement.localUrl,
          path: route,
          method: 'GET',
          headers: userB.headers,
        }),
        probeHttp({
          baseUrl: requirement.localUrl,
          path: route,
          method: 'GET',
        }),
      ]);

      if (isMeaningfulOwnedResource(respB.status, respB.bodyText)) {
        const cmp = compareOwnedResourceLeak(respA.bodyText, respB.bodyText);
        if (cmp.leaked) {
          findings.push({
            route,
            vector: 'userB',
            userAStatus: respA.status,
            challengerStatus: respB.status,
            structuralProof: cmp.structuralProof,
          });
        }
      }

      if (isMeaningfulOwnedResource(respAnon.status, respAnon.bodyText)) {
        const cmp = compareOwnedResourceLeak(respA.bodyText, respAnon.bodyText);
        if (cmp.leaked) {
          findings.push({
            route,
            vector: 'unauthenticated',
            userAStatus: respA.status,
            challengerStatus: respAnon.status,
            structuralProof: cmp.structuralProof,
          });
        }
      }
    }

    if (findings.length > 0) {
      const affectedRoutes = Array.from(
        new Set(findings.map((item) => sanitizeForTerminal(item.route))),
      );
      const proofLines = findings.slice(0, 20).map((item) => {
        const actor =
          item.vector === 'userB'
            ? `userB [${headerSummaryB}]`
            : 'unauthenticated [no auth headers]';
        return `${sanitizeForTerminal(item.route)}: userA [${headerSummaryA}] HTTP ${String(item.userAStatus)} vs ${actor} HTTP ${String(item.challengerStatus)} -> ${item.structuralProof}`;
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

    if (accessibleRoutes === 0) {
      return {
        id: 'auth/idor-cross-account',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped cross-account IDOR check (0 of ${String(candidateRoutes.length)} candidate route(s) returned 2xx resource data for userA).`,
        evidence: `Probed candidate routes with userA headers [${headerSummaryA}]: ${candidateRoutes.map((r) => sanitizeForTerminal(r)).join(', ')}. Verify --owned-route paths and userA credentials.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: 'auth/idor-cross-account',
      passed: true,
      severity: 'info',
      summary: `Verified ${String(accessibleRoutes)} userA owned route(s) enforced ownership isolation against userB and unauthenticated requests.`,
      evidence: `Verified routes (userA [${headerSummaryA}] vs userB [${headerSummaryB}] & unauthenticated): ${candidateRoutes.map((r) => sanitizeForTerminal(r)).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
