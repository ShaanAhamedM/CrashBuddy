import { sanitizeForTerminal } from '../core/terminal-text.js';
import { materializeRoutePath } from './http-probe.js';

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Normalizes a route path or trailing wildcard pattern (e.g., 'api/reset/' -> '/api/reset'). */
export function normalizeRoutePattern(raw: string): string | undefined {
  if (hasControlChar(raw) || raw.includes('\\')) {
    throw new Error(
      `Invalid ignore route pattern "${sanitizeForTerminal(raw)}": control characters and backslashes are not allowed.`,
    );
  }

  const trimmed = raw.trim();
  if (trimmed === '') {
    return undefined;
  }

  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  const collapsed = withLeadingSlash.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.slice(0, -1);
  }
  return collapsed;
}

/** Parses comma-separated and/or repeated `--ignore-routes` CLI values into normalized patterns. */
export function parseIgnoreRoutesOption(rawValues: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const rawValue of rawValues) {
    for (const part of rawValue.split(',')) {
      const pattern = normalizeRoutePattern(part);
      if (pattern !== undefined && !seen.has(pattern)) {
        seen.add(pattern);
        normalized.push(pattern);
      }
    }
  }

  return normalized;
}

function matchesRoutePattern(candidatePath: string, pattern: string): boolean {
  if (pattern === '/*') {
    return true;
  }
  if (pattern.endsWith('/*')) {
    const prefix = pattern.slice(0, -2);
    return candidatePath === prefix || candidatePath.startsWith(`${prefix}/`);
  }
  return candidatePath === pattern;
}

/**
 * Returns true when a discovered route (either its raw Next.js template path or its
 * materialized concrete path) matches any configured ignore route pattern.
 */
export function isRouteIgnored(
  urlPath: string,
  ignoredRoutes: readonly string[] | undefined,
): boolean {
  if (ignoredRoutes === undefined || ignoredRoutes.length === 0) {
    return false;
  }

  const rawNormalized = normalizeRoutePattern(urlPath);
  const materialized = normalizeRoutePattern(materializeRoutePath(urlPath));

  for (const rawPattern of ignoredRoutes) {
    const pattern = normalizeRoutePattern(rawPattern);
    if (pattern === undefined) {
      continue;
    }
    if (rawNormalized !== undefined && matchesRoutePattern(rawNormalized, pattern)) {
      return true;
    }
    if (materialized !== undefined && matchesRoutePattern(materialized, pattern)) {
      return true;
    }
  }

  return false;
}
