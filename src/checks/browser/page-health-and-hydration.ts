import type { ConsoleMessage, Page, Request, Response } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  sanitizeForTerminal,
  sanitizeSingleLineForTerminal,
} from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { VISUAL_CONTENT_SELECTOR } from './blank-page.js';
import { isHydrationMismatchMessage } from './hydration-detector.js';
import {
  isPageErrorAlreadyReported,
  parseUrlOrUndefined,
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withAlreadyReportedNote,
  withIsolatedPage,
} from './launcher.js';

const PAGE_HEALTH_CHECK_ID = 'browser/page-health-and-hydration';

interface RouteHealthReport {
  readonly route: string;
  readonly hydrationErrors: readonly string[];
  readonly pageErrors: readonly string[];
  readonly consoleErrors: readonly string[];
  readonly brokenImages: readonly string[];
  readonly server5xxResponses: readonly string[];
  readonly isBlankScreen: boolean;
  readonly navigationError?: string;
}

const MAX_EVIDENCE_ITEMS = 25;

interface BrowserRectLike {
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

interface BrowserImageLike {
  readonly complete: boolean;
  readonly naturalWidth: number;
  readonly currentSrc?: string;
  readonly loading?: string;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): BrowserRectLike;
}

interface BrowserElementLike {
  getBoundingClientRect(): { readonly width: number; readonly height: number };
}

interface BrowserDomGlobal {
  readonly innerWidth?: number;
  readonly innerHeight?: number;
  readonly performance?: {
    getEntriesByName?(name: string): readonly unknown[];
  };
  readonly document?: {
    readonly body: {
      readonly innerText: string;
      querySelectorAll(selector: string): Iterable<BrowserElementLike>;
    } | null;
    querySelectorAll(selector: string): Iterable<BrowserImageLike>;
  };
}

async function inspectDomHealth(
  page: Page,
  failedImageUrls: readonly string[],
): Promise<{
  readonly brokenImages: readonly string[];
  readonly isBlankScreen: boolean;
}> {
  return page.evaluate(({ knownFailedUrls, visualSelector }: { knownFailedUrls: readonly string[]; visualSelector: string }) => {
    function isDomGlobal(value: unknown): value is BrowserDomGlobal {
      return typeof value === 'object' && value !== null && 'document' in value;
    }

    const root: unknown = globalThis;
    if (!isDomGlobal(root) || root.document === undefined) {
      return { brokenImages: [], isBlankScreen: true };
    }

    const doc = root.document;
    const viewportHeight = typeof root.innerHeight === 'number' ? root.innerHeight : 720;
    const viewportWidth = typeof root.innerWidth === 'number' ? root.innerWidth : 1280;
    const failedSet = new Set(knownFailedUrls);
    const brokenImgs: string[] = [];
    const seenBroken = new Set<string>();

    for (const img of Array.from(doc.querySelectorAll('img'))) {
      const attrSrc = img.getAttribute('src')?.trim() ?? '';
      const currentSrc = typeof img.currentSrc === 'string' ? img.currentSrc.trim() : '';
      const displaySrc = attrSrc !== '' ? attrSrc : currentSrc;
      if (displaySrc === '') {
        continue;
      }

      const explicitlyFailed =
        (currentSrc !== '' && failedSet.has(currentSrc)) || failedSet.has(displaySrc);

      const loadingAttr = (img.loading ?? img.getAttribute('loading') ?? '').toLowerCase();
      if (loadingAttr === 'lazy' && !explicitlyFailed) {
        const rect = img.getBoundingClientRect();
        const isHiddenOrOffscreen =
          (rect.width === 0 && rect.height === 0) ||
          rect.top >= viewportHeight ||
          rect.bottom <= 0 ||
          rect.left >= viewportWidth ||
          rect.right <= 0;
        const fetchedEntries =
          currentSrc !== '' && typeof root.performance?.getEntriesByName === 'function'
            ? root.performance.getEntriesByName(currentSrc)
            : [];
        if (isHiddenOrOffscreen && fetchedEntries.length === 0) {
          // Deferred off-screen lazy image that the browser intentionally has not fetched yet.
          continue;
        }
      }

      if ((img.complete && img.naturalWidth === 0) || explicitlyFailed) {
        if (!seenBroken.has(displaySrc)) {
          seenBroken.add(displaySrc);
          brokenImgs.push(displaySrc);
        }
      }
    }

    const body = doc.body;
    if (body === null) {
      return { brokenImages: brokenImgs, isBlankScreen: true };
    }

    const bodyTextLength = body.innerText.trim().length;
    let visibleVisualElements = 0;
    for (const el of Array.from(body.querySelectorAll(visualSelector))) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        visibleVisualElements += 1;
        break;
      }
    }

    return {
      brokenImages: brokenImgs,
      isBlankScreen: bodyTextLength === 0 && visibleVisualElements === 0,
    };
  }, { knownFailedUrls: failedImageUrls, visualSelector: VISUAL_CONTENT_SELECTOR });
}

async function auditSingleRouteHealth(
  ctx: CheckContext,
  baseUrl: string,
  targetOrigin: string,
  route: string,
): Promise<RouteHealthReport> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const hydrationErrors: string[] = [];
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const server5xxResponses: string[] = [];
    const failedImageUrls = new Set<string>();

    const onPageError = (error: Error): void => {
      const msg = sanitizeSingleLineForTerminal(error.message);
      if (isHydrationMismatchMessage(error.message)) {
        hydrationErrors.push(msg);
      } else if (!isPageErrorAlreadyReported(ctx, PAGE_HEALTH_CHECK_ID, route, msg)) {
        pageErrors.push(msg);
      }
    };

    const onConsole = (msg: ConsoleMessage): void => {
      if (msg.type() !== 'error') {
        return;
      }
      const rawText = msg.text();
      const safeText = sanitizeSingleLineForTerminal(rawText);
      if (isHydrationMismatchMessage(rawText)) {
        hydrationErrors.push(safeText);
      } else {
        consoleErrors.push(safeText);
      }
    };

    const onResponse = (res: Response): void => {
      const status = res.status();
      if (res.request().resourceType() === 'image' && status >= 400) {
        failedImageUrls.add(res.url());
      }

      const resUrl = parseUrlOrUndefined(res.url());
      if (
        resUrl !== undefined &&
        resUrl.origin === targetOrigin &&
        status >= 500 &&
        !isRouteIgnored(resUrl.pathname, ctx.ignoredRoutes)
      ) {
        server5xxResponses.push(`${String(status)} ${sanitizeForTerminal(resUrl.pathname)}`);
      }
    };

    const onRequestFailed = (req: Request): void => {
      if (req.resourceType() === 'image') {
        failedImageUrls.add(req.url());
      }
    };

    page.on('pageerror', onPageError);
    page.on('console', onConsole);
    page.on('response', onResponse);
    page.on('requestfailed', onRequestFailed);

    try {
      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      let documentStatus: number;

      try {
        const response = await page.goto(targetUrl.href, {
          waitUntil: 'domcontentloaded',
          timeout: 10_000,
        });
        documentStatus = response?.status() ?? 0;
      } catch (navError: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw navError;
        }
        const detail = navError instanceof Error ? navError.message : String(navError);
        return {
          route: safeRoute,
          hydrationErrors,
          pageErrors,
          consoleErrors,
          brokenImages: [],
          server5xxResponses,
          isBlankScreen: false,
          navigationError: sanitizeSingleLineForTerminal(detail),
        };
      }

      await waitForNetworkIdleBounded(page, 3_000);
      await page.waitForTimeout(250);

      const domHealth = await inspectDomHealth(page, Array.from(failedImageUrls));

      return {
        route: safeRoute,
        hydrationErrors,
        pageErrors,
        consoleErrors,
        brokenImages: domHealth.brokenImages.map((src) => sanitizeForTerminal(src)),
        server5xxResponses,
        isBlankScreen: documentStatus === 200 && domHealth.isBlankScreen,
      };
    } finally {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
    }
  });
}

function summarizeRouteIssues(reports: readonly RouteHealthReport[]): {
  readonly highIssues: readonly string[];
  readonly mediumIssues: readonly string[];
  readonly affectedRoutes: readonly string[];
} {
  const highIssues: string[] = [];
  const mediumIssues: string[] = [];
  const affectedSet = new Set<string>();

  for (const r of reports) {
    if (r.navigationError !== undefined) {
      highIssues.push(`${r.route}: navigation failed (${r.navigationError})`);
      affectedSet.add(r.route);
    }
    for (const h of r.hydrationErrors) {
      highIssues.push(`${r.route}: React hydration mismatch (${h})`);
      affectedSet.add(r.route);
    }
    for (const err of r.pageErrors) {
      highIssues.push(`${r.route}: uncaught page error (${err})`);
      affectedSet.add(r.route);
    }
    for (const resp of r.server5xxResponses) {
      highIssues.push(`${r.route}: same-origin 5xx response (${resp})`);
      affectedSet.add(r.route);
    }
    if (r.isBlankScreen) {
      highIssues.push(`${r.route}: blank white screen rendered (empty body)`);
      affectedSet.add(r.route);
    }
    for (const img of r.brokenImages) {
      mediumIssues.push(`${r.route}: broken image failed to load (${img})`);
      affectedSet.add(r.route);
    }
    for (const ce of r.consoleErrors) {
      mediumIssues.push(`${r.route}: console.error (${ce})`);
      affectedSet.add(r.route);
    }
  }

  return {
    highIssues,
    mediumIssues,
    affectedRoutes: Array.from(affectedSet),
  };
}

export const pageHealthAndHydrationCheck: CheckPlugin = {
  id: 'browser/page-health-and-hydration',
  name: 'Page Health & Hydration Mismatch Check',
  category: 'browser',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/page-health-and-hydration', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;
    const reports: RouteHealthReport[] = [];

    for (const route of routes) {
      throwIfAborted(ctx.signal, 'Page health and hydration check aborted.');
      const report = await auditSingleRouteHealth(ctx, requirement.localUrl, targetOrigin, route);
      reports.push(report);
    }

    const { highIssues, mediumIssues, affectedRoutes } = summarizeRouteIssues(reports);
    const allIssues = [...highIssues, ...mediumIssues];

    if (allIssues.length === 0) {
      return {
        id: 'browser/page-health-and-hydration',
        passed: true,
        severity: 'info',
        summary: `Visited ${String(routes.length)} public route(s) cleanly with zero hydration errors, JS crashes, broken images, or 5xx responses.`,
        evidence: withAlreadyReportedNote(
          ctx,
          PAGE_HEALTH_CHECK_ID,
          `Clean routes: ${routes.map(sanitizeForTerminal).join(', ')}`,
        ),
        durationMs: elapsedMs(startedAt),
      };
    }

    const severity = highIssues.length > 0 ? 'high' : 'medium';
    const preview = allIssues.slice(0, MAX_EVIDENCE_ITEMS);
    const overflowNote =
      allIssues.length > MAX_EVIDENCE_ITEMS
        ? `\n...and ${String(allIssues.length - MAX_EVIDENCE_ITEMS)} more issue(s).`
        : '';

    return {
      id: 'browser/page-health-and-hydration',
      passed: false,
      severity,
      summary: `Detected ${String(allIssues.length)} frontend runtime/health issue(s) across ${String(affectedRoutes.length)} route(s).`,
      evidence: withAlreadyReportedNote(
        ctx,
        PAGE_HEALTH_CHECK_ID,
        `${preview.join('\n')}${overflowNote}`,
      ),
      ...(affectedRoutes.length > 0 ? { affectedTarget: affectedRoutes.join(', ') } : {}),
      fixHint:
        'Fix each error listed: make sure every script, image and stylesheet address exists, handle errors in click and load handlers, and, for server-rendered apps, make the first server render match the browser render (defer Date.now() and random values until after load).',
      durationMs: elapsedMs(startedAt),
    };
  },
};
