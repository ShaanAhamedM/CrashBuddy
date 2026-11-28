import { isDynamicUrl } from '../../discovery/route-parser.js';
import type { CheckContext } from '../../types/check.js';
import { materializeRoutePath } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

export const CAGE_STACK_TRACE_RE =
  /\b(?:SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError)\b|node_modules[\\/]|[\\/]\.next[\\/]server[\\/]|webpack-internal:\/\/|(?:\r?\n|\\n)\s+at\s+(?:[^\r\n]+:\d+:\d+\)?|\S+\s+\((?:<anonymous>|native)\))/;

/** Excludes admin/webhook routes from automated high-volume or chaos probing. */
export function isExcludedCageSegment(urlPath: string): boolean {
  return urlPath.split('/').some((segment) => {
    const lower = segment.toLowerCase();
    return (
      lower === 'admin' ||
      lower === 'admins' ||
      lower.startsWith('admin-') ||
      lower.endsWith('-admin') ||
      lower.startsWith('admin_') ||
      lower.endsWith('_admin') ||
      lower.includes('webhook')
    );
  });
}

/** Selects non-ignored static public page routes, prioritizing `/` first. */
export function selectCagePageTargets(
  ctx: CheckContext,
  maxPages: number = 10,
): readonly string[] {
  const targets: string[] = [];
  const seen = new Set<string>();

  if (!isRouteIgnored('/', ctx.ignoredRoutes)) {
    seen.add('/');
    targets.push('/');
  }

  for (const route of ctx.discovery.pageRoutes) {
    if (targets.length >= maxPages) {
      break;
    }
    if (route.isDynamic || isDynamicUrl(route.urlPath)) {
      continue;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes) || isExcludedCageSegment(route.urlPath)) {
      continue;
    }
    const materialized = materializeRoutePath(route.urlPath);
    if (!seen.has(materialized)) {
      seen.add(materialized);
      targets.push(materialized);
    }
  }

  return targets;
}

/** Selects non-ignored static GET API routes eligible for safe read probing. */
export function selectCageApiGetTargets(
  ctx: CheckContext,
  maxApis: number = 15,
): readonly string[] {
  const targets: string[] = [];
  const seen = new Set<string>();

  for (const route of ctx.discovery.apiRoutes) {
    if (targets.length >= maxApis) {
      break;
    }
    if (isDynamicUrl(route.urlPath)) {
      continue;
    }
    if (route.router !== 'pages' && !route.methods.includes('GET')) {
      continue;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes) || isExcludedCageSegment(route.urlPath)) {
      continue;
    }
    const materialized = materializeRoutePath(route.urlPath);
    if (!seen.has(materialized)) {
      seen.add(materialized);
      targets.push(materialized);
    }
  }

  return targets;
}

/**
 * Selects non-ignored static POST upload/export routes used only as a fallback trigger when
 * running `cage/read-only-filesystem` in standalone `--only` mode before other checks ran.
 */
export function selectCageUploadExportPostTargets(
  ctx: CheckContext,
  maxApis: number = 5,
): readonly string[] {
  const UPLOAD_EXPORT_PATH_RE = /(?:upload|export|file|attachment|media|report|save|backup)/i;
  const targets: string[] = [];
  const seen = new Set<string>();

  for (const route of ctx.discovery.apiRoutes) {
    if (targets.length >= maxApis) {
      break;
    }
    if (isDynamicUrl(route.urlPath)) {
      continue;
    }
    if (route.router !== 'pages' && !route.methods.includes('POST')) {
      continue;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes) || isExcludedCageSegment(route.urlPath)) {
      continue;
    }
    const materialized = materializeRoutePath(route.urlPath);
    if (!UPLOAD_EXPORT_PATH_RE.test(materialized)) {
      continue;
    }
    if (!seen.has(materialized)) {
      seen.add(materialized);
      targets.push(materialized);
    }
  }

  return targets;
}

/** Returns true when an optional AbortSignal has transitioned to aborted (safe across await boundaries). */
export function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Abort-aware timer sleep used between load-wave cool-down windows. */
export function sleepCancelable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(new Error('Audit check aborted during cage sleep.'));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(new Error('Audit check aborted during cage sleep.'));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
