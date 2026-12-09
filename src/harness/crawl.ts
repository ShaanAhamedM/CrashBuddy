import { isLoopbackHostname } from '../checks/load/local-guard.js';
import { isRouteIgnored } from '../checks/route-filter.js';
import { isRiskyPath } from './risky-actions.js';

const MAX_PAGES = 25;
const MAX_DEPTH = 2;
const MAX_ROUTES = 60;
const MAX_PATH_LENGTH = 200;
const MAX_BODY_CHARS = 512 * 1024;
const REQUEST_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 20_000;

const ASSET_EXTENSION_RE =
  /\.(?:css|js|mjs|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|pdf|zip|gz|mp[34]|webm|json|xml|txt)$/i;

const LINK_RE = /<(?:a|area)\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const FORM_RE = /<form\b[^>]*?\baction\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SITEMAP_LOC_RE = /<loc>\s*([^<\s]+)\s*<\/loc>/gi;

export interface CrawlOptions {
  readonly baseUrl: string;
  readonly ignoredRoutes?: readonly string[];
  readonly signal?: AbortSignal;
  /** Replaceable for tests. */
  readonly fetchImpl?: typeof fetch;
}

/**
 * Turns a link, form action or sitemap entry into a plain page path on the same site, or
 * undefined when it points elsewhere, to a file, to something odd, or to a risky action.
 */
export function toSafePath(raw: string, base: URL): string | undefined {
  let resolved: URL;
  try {
    resolved = new URL(raw.trim(), base);
  } catch {
    return undefined;
  }
  if (resolved.origin !== base.origin) {
    return undefined;
  }
  let path = resolved.pathname;
  try {
    path = decodeURI(path);
  } catch {
    return undefined;
  }
  if (path.length > MAX_PATH_LENGTH || !/^[\x21-\x7e]+$/.test(path) || !path.startsWith('/')) {
    return undefined;
  }
  if (ASSET_EXTENSION_RE.test(path) || isRiskyPath(path)) {
    return undefined;
  }
  return path;
}

function extractMatches(text: string, pattern: RegExp): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value !== undefined && value !== '') {
      found.push(value);
    }
  }
  return found;
}

/**
 * A small, polite crawl of one local site: starts at `/` and the sitemap, follows same-origin
 * links and form targets (GET only, a few pages deep), and returns the page paths it found. It
 * exists so the attack checks and the browser checks have routes to test on stacks where
 * CrashBuddy cannot read the routes from the code. It never leaves the starting origin, never
 * follows log-out or delete style links, and is bounded in pages, time and memory.
 * Refuses (returns nothing) for non-local addresses.
 */
export async function crawlSite(options: CrawlOptions): Promise<readonly string[]> {
  let base: URL;
  try {
    base = new URL(options.baseUrl);
  } catch {
    return [];
  }
  if (!isLoopbackHostname(base.hostname)) {
    return [];
  }

  const doFetch = options.fetchImpl ?? fetch;
  const deadline = Date.now() + TOTAL_TIMEOUT_MS;
  const found = new Set<string>();
  const visited = new Set<string>();
  const queue: Array<{ path: string; depth: number }> = [{ path: '/', depth: 0 }];

  const allowed = (path: string): boolean => !isRouteIgnored(path, options.ignoredRoutes);

  const request = async (path: string): Promise<Response | undefined> => {
    const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS)];
    if (options.signal !== undefined) {
      signals.push(options.signal);
    }
    try {
      return await doFetch(new URL(path, base), {
        redirect: 'manual',
        headers: { accept: 'text/html,application/xml;q=0.9,*/*;q=0.5' },
        signal: AbortSignal.any(signals),
      });
    } catch {
      return undefined;
    }
  };

  const sitemap = await request('/sitemap.xml');
  if (sitemap?.ok === true) {
    const text = (await sitemap.text()).slice(0, MAX_BODY_CHARS);
    for (const loc of extractMatches(text, SITEMAP_LOC_RE).slice(0, MAX_PAGES)) {
      const path = toSafePath(loc, base);
      if (path !== undefined && allowed(path)) {
        queue.push({ path, depth: 1 });
      }
    }
  }

  let pagesFetched = 0;
  while (queue.length > 0 && pagesFetched < MAX_PAGES && Date.now() < deadline) {
    if (options.signal?.aborted === true) {
      break;
    }
    const next = queue.shift();
    if (next === undefined || visited.has(next.path)) {
      continue;
    }
    visited.add(next.path);
    pagesFetched += 1;

    const response = await request(next.path);
    if (response === undefined) {
      continue;
    }
    const { status } = response;
    if (status === 404 || status === 410 || status >= 500) {
      await response.body?.cancel();
      continue;
    }
    if (found.size < MAX_ROUTES) {
      found.add(next.path);
    }

    if (status >= 300 && status < 400) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      const target = location === null ? undefined : toSafePath(location, new URL(next.path, base));
      if (target !== undefined && allowed(target)) {
        queue.push({ path: target, depth: next.depth });
      }
      continue;
    }

    const type = response.headers.get('content-type') ?? '';
    if (!/text\/html/i.test(type) || next.depth >= MAX_DEPTH) {
      await response.body?.cancel();
      continue;
    }
    const html = (await response.text()).slice(0, MAX_BODY_CHARS);
    const here = new URL(next.path, base);
    for (const raw of [...extractMatches(html, LINK_RE), ...extractMatches(html, FORM_RE)]) {
      const path = toSafePath(raw, here);
      if (path !== undefined && allowed(path) && !visited.has(path)) {
        queue.push({ path, depth: next.depth + 1 });
      }
    }
  }

  return [...found].sort();
}
