import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import { forEachBoundedFile, makePassResult, makeSkippedResult } from './project-files.js';

const CHECK_ID = 'quality/hidden-from-search-engines';

/** Where frameworks serve robots.txt from. */
const ROBOTS_TXT_PATHS: ReadonlySet<string> = new Set([
  'robots.txt',
  'public/robots.txt',
  'static/robots.txt',
  'app/robots.txt',
  'src/app/robots.txt',
]);

const SCRIPT_EXTENSIONS = ['tsx', 'jsx', 'ts', 'js'];

function withScriptExtensions(paths: readonly string[]): string[] {
  return paths.flatMap((path) => SCRIPT_EXTENSIONS.map((ext) => `${path}.${ext}`));
}

/** Next.js can also build robots.txt from code. */
const ROBOTS_CODE_PATHS: ReadonlySet<string> = new Set(
  withScriptExtensions(['app/robots', 'src/app/robots']),
);

/**
 * The files that set the head of every page. A "noindex" here hides the whole site; one on a
 * single page (a thank-you or admin page) is normal and is not looked at.
 */
const ROOT_PAGE_PATHS: ReadonlySet<string> = new Set([
  'index.html',
  'public/index.html',
  'src/app.html',
  ...withScriptExtensions([
    'app/layout',
    'src/app/layout',
    'pages/_document',
    'src/pages/_document',
    'pages/_app',
    'src/pages/_app',
  ]),
]);

function isWatchedFile(path: string): boolean {
  return ROBOTS_TXT_PATHS.has(path) || ROBOTS_CODE_PATHS.has(path) || ROOT_PAGE_PATHS.has(path);
}

/**
 * Reads robots.txt the way search engines do: rules belong to the "User-agent" lines just above
 * them. Returns the line number of a "Disallow: /" that applies to every crawler (`*`), unless the
 * same group also says "Allow: /". A block for one named bot, such as an AI crawler, is fine.
 */
export function findSiteWideBlock(content: string): number | undefined {
  let groupAgents: string[] = [];
  let groupHasRules = false;
  let blockLine: number | undefined;
  let allowsRoot = false;
  let result: number | undefined;

  const closeGroup = (): void => {
    if (groupAgents.includes('*') && blockLine !== undefined && !allowsRoot) {
      result ??= blockLine;
    }
    groupAgents = [];
    groupHasRules = false;
    blockLine = undefined;
    allowsRoot = false;
  };

  const lines = content.split(/\r?\n/);
  lines.forEach((rawLine, index) => {
    const line = rawLine.replace(/#.*$/, '').trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (match === null) {
      return;
    }
    const field = (match[1] ?? '').toLowerCase();
    const value = (match[2] ?? '').trim();
    if (field === 'user-agent') {
      if (groupHasRules) {
        closeGroup();
      }
      groupAgents.push(value);
      return;
    }
    if (field === 'disallow' || field === 'allow') {
      groupHasRules = true;
      if (value === '/' || value === '/*') {
        if (field === 'disallow') {
          blockLine ??= index + 1;
        } else {
          allowsRoot = true;
        }
      }
    }
  });
  closeGroup();
  return result;
}

/** Finds `rules: { userAgent: '*', disallow: '/' }` in a Next.js robots.ts with a single rule. */
export function findSiteWideBlockInCode(content: string): number | undefined {
  const agents = content.match(/\buserAgent\s*:/g) ?? [];
  if (agents.length !== 1 || !/\buserAgent\s*:\s*['"`]\*['"`]/.test(content)) {
    return undefined;
  }
  if (/\ballow\s*:\s*['"`]\/['"`]/.test(content)) {
    return undefined;
  }
  const lines = content.split(/\r?\n/);
  const index = lines.findIndex((line) => /\bdisallow\s*:\s*(?:\[\s*)?['"`]\/['"`]/.test(line));
  return index === -1 ? undefined : index + 1;
}

const META_TAG_RE = /<meta\b[^>]*>/gi;
const ROBOTS_NAME_RE = /\bname\s*=\s*["'](?:robots|googlebot)["']/i;
const NOINDEX_CONTENT_RE = /\bcontent\s*=\s*["'][^"']*\bnoindex\b/i;
const NEXT_METADATA_NOINDEX_RE =
  /\brobots\s*:\s*(?:\{[^}]{0,300}?\bindex\s*:\s*false\b|['"`][^'"`]*\bnoindex\b)/;

function lineOf(content: string, index: number): number {
  return content.slice(0, index).split('\n').length;
}

/**
 * Finds a site-wide "noindex": a `<meta name="robots" content="noindex">` tag, or Next.js
 * `metadata.robots` set to `{ index: false }` or "noindex". Returns its line number.
 */
export function findNoindex(content: string): number | undefined {
  for (const match of content.matchAll(META_TAG_RE)) {
    if (ROBOTS_NAME_RE.test(match[0]) && NOINDEX_CONTENT_RE.test(match[0])) {
      return lineOf(content, match.index);
    }
  }
  const metadata = NEXT_METADATA_NOINDEX_RE.exec(content);
  return metadata === null ? undefined : lineOf(content, metadata.index);
}

function findHiddenSite(relPath: string, content: string): ProjectFinding | undefined {
  let line: number | undefined;
  let message: string;
  if (ROBOTS_TXT_PATHS.has(relPath)) {
    line = findSiteWideBlock(content);
    message = 'every search engine is told to skip the whole site';
  } else if (ROBOTS_CODE_PATHS.has(relPath)) {
    line = findSiteWideBlockInCode(content);
    message = 'every search engine is told to skip the whole site';
  } else {
    line = findNoindex(content);
    message = 'every page is marked "noindex", so search engines will not list the site';
  }
  return line === undefined
    ? undefined
    : { relPath, line, severity: 'medium', message: `${relPath}:${String(line)}  ${message}` };
}

/** Flags settings that keep the whole site out of Google: robots.txt blocks and a root noindex. */
export const hiddenFromSearchEnginesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Site hidden from search engines',
  category: 'config',
  description:
    'Flags a robots.txt "Disallow: /" for every crawler and a "noindex" in the root page or layout, which keep the whole site out of Google.',
  requiresServer: false,
  appliesTo: (ctx: CheckContext): boolean => ctx.discovery.projectFiles.some(isWatchedFile),
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const files = ctx.discovery.projectFiles.filter(isWatchedFile);
    if (files.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no robots.txt or root page in this project');
    }

    const findings: ProjectFinding[] = [];
    const scan = await forEachBoundedFile(ctx, files, ({ relPath, content }) => {
      const finding = findHiddenSite(relPath, content);
      if (finding !== undefined) {
        findings.push(finding);
      }
    });

    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'Search engines are allowed to list the site.',
        `Checked ${files.join(', ')}.`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: 'The site is hidden from Google and other search engines.',
      fixHint:
        'Before launch, change "Disallow: /" under "User-agent: *" in robots.txt to "Allow: /" (blocks for named bots are fine), and remove the site-wide noindex. Both are fine on a staging copy, as long as the live site gets the open version.',
      partial: scan.partial,
    });
  },
};
