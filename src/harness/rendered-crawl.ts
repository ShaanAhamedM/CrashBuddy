import type { Page } from 'playwright';
import { isLoopbackHostname } from '../checks/load/local-guard.js';
import { isRouteIgnored } from '../checks/route-filter.js';
import { capturePageSnapshot } from '../explorer/page-snapshot.js';
import { installRequestGuard } from '../explorer/request-guard.js';
import { toSafePath } from './crawl.js';

const DEFAULT_MAX_PAGES = 8;
const MAX_DEPTH = 2;
const MAX_ROUTES = 60;
const MAX_LINKS_PER_PAGE = 200;
const PAGE_TIMEOUT_MS = 10_000;
/** Client-side apps often add their menu a moment after `load`; wait this long at most. */
const SETTLE_TIMEOUT_MS = 2_000;
const DEFAULT_TOTAL_TIMEOUT_MS = 30_000;

export interface RenderedCrawlOptions {
  readonly baseUrl: string;
  /**
   * Opens a fresh browser page, runs `use` and closes it (BrowserSession.withPage, with the run's
   * cancel signal already bound).
   */
  readonly openPage: <T>(use: (page: Page) => Promise<T>) => Promise<T>;
  readonly ignoredRoutes?: readonly string[];
  readonly signal?: AbortSignal;
  readonly maxPages?: number;
  readonly totalTimeoutMs?: number;
}

/**
 * Finds the pages of a site whose links only exist after JavaScript runs (React, Vue or Svelte
 * apps built with Vite and similar). The plain crawl reads raw HTML, and on such a site the HTML
 * is an empty shell, so it only ever finds `/`. This opens the pages in the real browser, lets
 * the app draw itself, and reads the links it shows. It only reads links; it never clicks, types
 * or submits anything. It stays on the local site, skips log-out and delete style links, and is
 * bounded in pages and time. It never throws: if the browser cannot be used it returns what it
 * found so far, and the browser checks report the browser problem themselves.
 */
export async function crawlRenderedLinks(
  options: RenderedCrawlOptions,
): Promise<readonly string[]> {
  if (!URL.canParse(options.baseUrl)) {
    return [];
  }
  const base = new URL(options.baseUrl);
  if (!isLoopbackHostname(base.hostname)) {
    return [];
  }

  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const deadline = Date.now() + (options.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS);
  const allowed = (path: string): boolean => !isRouteIgnored(path, options.ignoredRoutes);
  const found = new Set<string>();
  const visited = new Set<string>();
  const queue = [{ path: '/', depth: 0 }];

  const stopped = (): boolean => options.signal?.aborted === true || Date.now() >= deadline;

  try {
    await options.openPage(async (page) => {
      await installRequestGuard(page, base.origin);
      while (queue.length > 0 && visited.size < maxPages && !stopped()) {
        const next = queue.shift();
        if (next === undefined || visited.has(next.path)) {
          continue;
        }
        visited.add(next.path);

        const remaining = deadline - Date.now();
        try {
          await page.goto(new URL(next.path, base).href, {
            waitUntil: 'load',
            timeout: Math.min(PAGE_TIMEOUT_MS, remaining),
          });
          await page
            .waitForLoadState('networkidle', { timeout: Math.min(SETTLE_TIMEOUT_MS, remaining) })
            .catch(() => undefined);
        } catch {
          // A page that fails to load is the browser checks' business; keep looking elsewhere.
          continue;
        }

        // A redirect may have taken the app somewhere else on the site; read links relative to it.
        const here = new URL(page.url());
        if (here.origin !== base.origin) {
          continue;
        }
        let links: readonly string[];
        try {
          const snapshot = await capturePageSnapshot(page, {
            maxLinks: MAX_LINKS_PER_PAGE,
            maxButtons: 0,
            maxForms: 0,
            maxFieldsPerForm: 0,
          });
          links = snapshot.links;
        } catch {
          continue;
        }
        for (const raw of links) {
          const path = toSafePath(raw, here);
          if (path === undefined || !allowed(path)) {
            continue;
          }
          if (found.size < MAX_ROUTES) {
            found.add(path);
          }
          // Pages two clicks from the start are listed but not opened, like the plain crawl.
          if (next.depth + 1 < MAX_DEPTH && !visited.has(path)) {
            queue.push({ path, depth: next.depth + 1 });
          }
        }
      }
    });
  } catch {
    // Browser could not start or the run was cancelled; return what was found so far.
  }

  return [...found].sort();
}
