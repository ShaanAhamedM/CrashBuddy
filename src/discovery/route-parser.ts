const APP_PAGE_FILE_RE = /^page\.(ts|tsx|js|jsx)$/;
const APP_ROUTE_FILE_RE = /^route\.(ts|js)$/;
const PAGES_EXT_RE = /\.(ts|tsx|js|jsx)$/;
const ROUTE_GROUP_RE = /^\([^.)][^)]*\)$/;
const DYNAMIC_SEGMENT_RE = /\[.+?\]/;
const IGNORED_PAGES_BASENAMES = new Set(['_app', '_document', '_error']);
const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

const COMMENT_OR_STRING_RE =
  /`(?:\\[\s\S]|[^\\`])*`|'(?:\\.|[^'\\\r\n])*'|"(?:\\.|[^"\\\r\n])*"|\/\*[\s\S]*?\*\/|\/\/.*$/gm;

const USE_SERVER_DIRECTIVE_RE =
  /(?:^|[;{])\s*(?:'use server'|"use server")\s*(?:;|$|\r?\n)/m;

/** Strips JavaScript/TypeScript comments while preserving string literals. */
export function stripComments(source: string): string {
  return source.replace(COMMENT_OR_STRING_RE, (match) => {
    if (match.startsWith('/*')) {
      return ' ';
    }
    if (match.startsWith('//')) {
      return '';
    }
    return match;
  });
}

/** Returns true when a URL path contains dynamic Next.js route parameters. */
export function isDynamicUrl(urlPath: string): boolean {
  return DYNAMIC_SEGMENT_RE.test(urlPath);
}

/** Returns true when a filename is an App Router page file. */
export function isAppPageFile(fileName: string): boolean {
  return APP_PAGE_FILE_RE.test(fileName);
}

/** Returns true when a filename is an App Router API route handler file. */
export function isAppRouteFile(fileName: string): boolean {
  return APP_ROUTE_FILE_RE.test(fileName);
}

/**
 * Normalizes an App Router file path (relative to app/ or src/app/) into a URL path.
 * Returns undefined if the file resides inside a private folder starting with _.
 */
export function normalizeAppRouterSegments(relPathInsideAppDir: string): string | undefined {
  const segments = relPathInsideAppDir.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return undefined;
  }

  const dirSegments = segments.slice(0, -1);
  if (dirSegments.some((segment) => segment.startsWith('_'))) {
    return undefined;
  }

  const publicSegments = dirSegments.filter(
    (segment) => !ROUTE_GROUP_RE.test(segment) && !segment.startsWith('@'),
  );

  return publicSegments.length === 0 ? '/' : `/${publicSegments.join('/')}`;
}

/** Extracts exported HTTP method names from an App Router route.ts/route.js file. */
export function extractRouteMethods(source: string): string[] {
  const cleaned = stripComments(source);
  const methods: string[] = [];

  for (const method of HTTP_METHODS) {
    const fnExport = new RegExp(`\\bexport\\s+(?:async\\s+)?function\\s+${method}\\b`);
    const varExport = new RegExp(`\\bexport\\s+(?:const|let|var)\\s+${method}\\b`);
    const namedExport = new RegExp(
      `\\bexport\\s*\\{[^}]*(?:\\bas\\s+${method}\\b|\\b${method}\\b(?!\\s+as\\b))[^}]*\\}`,
    );

    if (fnExport.test(cleaned) || varExport.test(cleaned) || namedExport.test(cleaned)) {
      methods.push(method);
    }
  }

  return methods;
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
  if (relPathInsidePagesDir.endsWith('.d.ts') || !PAGES_EXT_RE.test(relPathInsidePagesDir)) {
    return undefined;
  }

  const withoutExt = relPathInsidePagesDir.replace(PAGES_EXT_RE, '');
  const segments = withoutExt.split('/').filter((segment) => segment.length > 0);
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

/** Returns true when a source file contains a 'use server' or "use server" directive. */
export function hasUseServerDirective(source: string): boolean {
  const cleaned = stripComments(source);
  return USE_SERVER_DIRECTIVE_RE.test(cleaned);
}
