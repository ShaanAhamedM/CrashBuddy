import { isDynamicUrl } from '../../discovery/route-parser.js';
import { isRiskyPath } from '../../harness/risky-actions.js';
import type { CheckContext } from '../../types/check.js';
import { isExcludedCageSegment } from '../cage/route-targets.js';
import { materializeRoutePath } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

/** How many pages are visited to find out which ones use a service. */
export const MAX_PROBE_ROUTES = 12;

/**
 * Picks the plain pages to visit while something underneath is broken: the home page first, then
 * the pages found in the code or by following links. Pages with a variable part, pages the user
 * asked to leave alone, admin and webhook pages, and anything whose name suggests it changes data
 * (log out, delete, checkout) are never chosen, because visiting them is not safe.
 */
export function selectProbeRoutes(
  ctx: CheckContext,
  max: number = MAX_PROBE_ROUTES,
): readonly string[] {
  const chosen: string[] = [];
  const seen = new Set<string>();
  for (const raw of ['/', ...ctx.discoveredRoutes]) {
    if (chosen.length >= max) {
      break;
    }
    if (isDynamicUrl(raw)) {
      continue;
    }
    const path = materializeRoutePath(raw);
    if (seen.has(path)) {
      continue;
    }
    seen.add(path);
    if (
      isRouteIgnored(path, ctx.ignoredRoutes) ||
      isExcludedCageSegment(path) ||
      isRiskyPath(path)
    ) {
      continue;
    }
    chosen.push(path);
  }
  return chosen;
}
