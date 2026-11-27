const APP_PAGE_FILE_RE = /^page\.(ts|tsx|js|jsx)$/;
const APP_ROUTE_FILE_RE = /^route\.(ts|tsx|js|jsx)$/;
const PAGES_EXT_RE = /\.(ts|tsx|js|jsx)$/;
const DECLARATION_FILE_RE = /\.d\.(ts|mts|cts)$/;
const ROUTE_GROUP_RE = /^\([^.)][^)]*\)$/;
const INTERCEPTING_SEGMENT_RE = /^\(\.{1,3}\)/;
const ENCODED_UNDERSCORE_RE = /^%5F/i;
const DYNAMIC_SEGMENT_RE = /\[.+?\]/;
const IGNORED_PAGES_BASENAMES = new Set(['_app', '_document', '_error']);

/** Splits a relative path on both POSIX and Windows separators, dropping empty segments. */
function splitPathSegments(relPath: string): string[] {
  return relPath.split(/[\\/]+/).filter((segment) => segment.length > 0 && segment !== '.');
}

/** Returns true when a URL path contains dynamic Next.js route parameters. */
export function isDynamicUrl(urlPath: string): boolean {
  return DYNAMIC_SEGMENT_RE.test(urlPath);
}

/** Returns true when a filename is an App Router page file. */
export function isAppPageFile(fileName: string): boolean {
  return APP_PAGE_FILE_RE.test(fileName);
}

/** Returns true when a filename is an App Router route handler file (route.ts/tsx/js/jsx). */
export function isAppRouteFile(fileName: string): boolean {
  return APP_ROUTE_FILE_RE.test(fileName);
}

/** Returns true when a filename is a TypeScript declaration file. */
export function isDeclarationFile(fileName: string): boolean {
  return DECLARATION_FILE_RE.test(fileName);
}

/**
 * Normalizes an App Router file path (relative to app/ or src/app/) into a URL path.
 * Returns undefined for files inside private `_folders` and for intercepting routes
 * (`(.)x`, `(..)x`, `(...)x`), which never own a URL of their own.
 * Route groups `(group)` and parallel slots `@slot` are removed; `%5F` decodes to `_`.
 */
export function normalizeAppRouterSegments(relPathInsideAppDir: string): string | undefined {
  const segments = splitPathSegments(relPathInsideAppDir);
  if (segments.length === 0) {
    return undefined;
  }

  const dirSegments = segments.slice(0, -1);
  if (
    dirSegments.some(
      (segment) => segment.startsWith('_') || INTERCEPTING_SEGMENT_RE.test(segment),
    )
  ) {
    return undefined;
  }

  const publicSegments = dirSegments
    .filter((segment) => !ROUTE_GROUP_RE.test(segment) && !segment.startsWith('@'))
    .map((segment) => segment.replace(ENCODED_UNDERSCORE_RE, '_'));

  return publicSegments.length === 0 ? '/' : `/${publicSegments.join('/')}`;
}

export interface ClassifiedPagesFile {
  readonly kind: 'page' | 'api';
  readonly urlPath: string;
}

/**
 * Classifies and normalizes a Pages Router file path (relative to pages/ or src/pages/).
 * Ignores TypeScript declaration files and _app, _document, and _error special pages.
 */
export function classifyPagesFile(
  relPathInsidePagesDir: string,
): ClassifiedPagesFile | undefined {
  if (isDeclarationFile(relPathInsidePagesDir) || !PAGES_EXT_RE.test(relPathInsidePagesDir)) {
    return undefined;
  }

  const withoutExt = relPathInsidePagesDir.replace(PAGES_EXT_RE, '');
  const segments = splitPathSegments(withoutExt);
  const firstSegment = segments[0];
  const lastSegment = segments[segments.length - 1];

  if (firstSegment === undefined || lastSegment === undefined) {
    return undefined;
  }

  if (segments.length === 1 && IGNORED_PAGES_BASENAMES.has(firstSegment)) {
    return undefined;
  }

  const isApi = firstSegment === 'api';
  const urlSegments = lastSegment === 'index' ? segments.slice(0, -1) : segments;
  const urlPath = urlSegments.length === 0 ? '/' : `/${urlSegments.join('/')}`;

  return {
    kind: isApi ? 'api' : 'page',
    urlPath,
  };
}
