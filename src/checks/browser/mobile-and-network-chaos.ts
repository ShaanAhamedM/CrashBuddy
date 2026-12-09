import type { Response, Route } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  sanitizeForTerminal,
  sanitizeSingleLineForTerminal,
} from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { isRenderedPageBlank } from './blank-page.js';
import {
  isPageErrorAlreadyReported,
  parseUrlOrUndefined,
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withAlreadyReportedNote,
  withIsolatedPage,
} from './launcher.js';

const MOBILE_CHAOS_CHECK_ID = 'browser/mobile-and-network-chaos';

const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const MAX_NETWORK_CHAOS_ROUTES = 3;
const API_PATH_RE = /\/api(?:\/|$)/;
const CLOSED_TARGET_RE = /target page, context or browser has been closed|route is already handled/i;

interface BrowserComputedStyleLike {
  readonly overflowX?: string;
}

interface BrowserViewportGlobal {
  readonly innerWidth?: number;
  getComputedStyle?(el: unknown): BrowserComputedStyleLike;
  readonly document?: {
    readonly documentElement?: {
      readonly scrollWidth?: number;
      readonly clientWidth?: number;
    } | null;
    readonly body?: {
      readonly scrollWidth?: number;
      readonly innerText?: string;
    } | null;
  };
}

interface MobileViewportMetrics {
  readonly scrollWidth: number;
  readonly viewportWidth: number;
}

function buildKnownApiPathnameSet(ctx: CheckContext): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const api of ctx.discovery.apiRoutes) {
    paths.add(api.urlPath);
    paths.add(materializeRoutePath(api.urlPath));
  }
  return paths;
}

async function measureMobileHorizontalOverflow(
  ctx: CheckContext,
  baseUrl: string,
  targetOrigin: string,
  route: string,
): Promise<{
  readonly highIssues: readonly string[];
  readonly mediumIssues: readonly string[];
}> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(
    ctx,
    async (page) => {
      const highIssues: string[] = [];
      const mediumIssues: string[] = [];

      const onPageError = (error: Error): void => {
        if (
          isPageErrorAlreadyReported(
            ctx,
            MOBILE_CHAOS_CHECK_ID,
            route,
            sanitizeSingleLineForTerminal(error.message),
          )
        ) {
          return;
        }
        highIssues.push(
          `${safeRoute} [mobile 390x844]: uncaught JS error (${sanitizeSingleLineForTerminal(error.message)})`,
        );
      };

      const onResponse = (res: Response): void => {
        const resUrl = parseUrlOrUndefined(res.url());
        if (
          resUrl !== undefined &&
          resUrl.origin === targetOrigin &&
          res.status() >= 500 &&
          !isRouteIgnored(resUrl.pathname, ctx.ignoredRoutes)
        ) {
          highIssues.push(
            `${safeRoute} [mobile 390x844]: HTTP ${String(res.status())} from ${sanitizeForTerminal(resUrl.pathname)}`,
          );
        }
      };

      page.on('pageerror', onPageError);
      page.on('response', onResponse);

      try {
        const targetUrl = resolveSafeProbeUrl(baseUrl, route);
        try {
          await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        } catch (navError: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw navError;
          }
          const detail = navError instanceof Error ? navError.message : String(navError);
          highIssues.push(
            `${safeRoute} [mobile 390x844]: navigation failed (${sanitizeSingleLineForTerminal(detail)})`,
          );
          return { highIssues, mediumIssues };
        }

        await waitForNetworkIdleBounded(page, 2_500);
        await page.waitForTimeout(150);

        const metrics: MobileViewportMetrics = await page.evaluate(() => {
          function isViewportGlobal(value: unknown): value is BrowserViewportGlobal {
            return typeof value === 'object' && value !== null;
          }

          const root: unknown = globalThis;
          if (!isViewportGlobal(root)) {
            return { scrollWidth: 390, viewportWidth: 390 };
          }

          const innerWidth = typeof root.innerWidth === 'number' ? root.innerWidth : 390;
          const docEl = root.document?.documentElement;
          const body = root.document?.body;

          const clientWidth =
            typeof docEl?.clientWidth === 'number' && docEl.clientWidth > 0
              ? docEl.clientWidth
              : innerWidth;
          const docScrollWidth =
            typeof docEl?.scrollWidth === 'number' ? docEl.scrollWidth : clientWidth;
          const bodyScrollWidth =
            typeof body?.scrollWidth === 'number' ? body.scrollWidth : clientWidth;

          const docOverflowX =
            docEl !== null && docEl !== undefined && typeof root.getComputedStyle === 'function'
              ? (root.getComputedStyle(docEl).overflowX ?? 'visible')
              : 'visible';
          const bodyOverflowX =
            body !== null && body !== undefined && typeof root.getComputedStyle === 'function'
              ? (root.getComputedStyle(body).overflowX ?? 'visible')
              : 'visible';

          const clipsHorizontal =
            docOverflowX === 'hidden' ||
            docOverflowX === 'clip' ||
            bodyOverflowX === 'hidden' ||
            bodyOverflowX === 'clip';

          const scrollWidth = clipsHorizontal
            ? docScrollWidth
            : Math.max(docScrollWidth, bodyScrollWidth);

          return {
            scrollWidth,
            viewportWidth: Math.min(innerWidth, clientWidth),
          };
        });

        const effectiveViewportWidth = Math.min(metrics.viewportWidth, MOBILE_VIEWPORT.width);
        if (metrics.scrollWidth > effectiveViewportWidth + 1) {
          mediumIssues.push(
            `${safeRoute} [mobile 390x844]: horizontal layout overflow (scrollWidth=${String(metrics.scrollWidth)}px > viewportWidth=${String(effectiveViewportWidth)}px)`,
          );
        }

        return { highIssues, mediumIssues };
      } finally {
        page.off('pageerror', onPageError);
        page.off('response', onResponse);
      }
    },
    {
      viewport: MOBILE_VIEWPORT,
      isMobile: true,
      hasTouch: true,
    },
  );
}

async function testApi503Resilience(
  ctx: CheckContext,
  baseUrl: string,
  targetOrigin: string,
  knownApiPaths: ReadonlySet<string>,
  route: string,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const highIssues: string[] = [];

    const onPageError = (error: Error): void => {
      if (
        isPageErrorAlreadyReported(
          ctx,
          MOBILE_CHAOS_CHECK_ID,
          route,
          sanitizeSingleLineForTerminal(error.message),
        )
      ) {
        return;
      }
      highIssues.push(
        `${safeRoute} [API 503 chaos]: unhandled frontend crash (${sanitizeSingleLineForTerminal(error.message)})`,
      );
    };
    page.on('pageerror', onPageError);

    let injected503Count = 0;

    await page.route('**/*', async (routeHandler: Route) => {
      const request = routeHandler.request();
      const parsedUrl = parseUrlOrUndefined(request.url());
      const resourceType = request.resourceType();

      const isClientApiCall =
        parsedUrl !== undefined &&
        parsedUrl.origin === targetOrigin &&
        !isRouteIgnored(parsedUrl.pathname, ctx.ignoredRoutes) &&
        (resourceType === 'fetch' || resourceType === 'xhr') &&
        (API_PATH_RE.test(parsedUrl.pathname) ||
          knownApiPaths.has(parsedUrl.pathname) ||
          request.headers()['next-action'] !== undefined);

      try {
        if (!isClientApiCall) {
          await routeHandler.continue();
          return;
        }

        injected503Count += 1;
        await routeHandler.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Service Unavailable (CrashBuddy API 503 chaos injection)' }),
        });
      } catch (routeError: unknown) {
        const detail = routeError instanceof Error ? routeError.message : String(routeError);
        if (!CLOSED_TARGET_RE.test(detail)) {
          highIssues.push(
            `${safeRoute} [API 503 chaos]: route interceptor failed (${sanitizeSingleLineForTerminal(detail)})`,
          );
        }
      }
    });

    const targetUrl = resolveSafeProbeUrl(baseUrl, route);
    try {
      const firstNav = await page.goto(targetUrl.href, {
        waitUntil: 'domcontentloaded',
        timeout: 10_000,
      });
      await waitForNetworkIdleBounded(page, 1_500);
      const reloadNav = await page.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 });
      await waitForNetworkIdleBounded(page, 1_500);
      await page.waitForTimeout(200);

      const finalStatus = reloadNav?.status() ?? firstNav?.status() ?? 0;
      if (injected503Count > 0 && finalStatus === 200 && (await isRenderedPageBlank(page))) {
        highIssues.push(
          `${safeRoute} [API 503 chaos]: page collapsed to a blank white screen after ${String(injected503Count)} injected API 503 response(s)`,
        );
      }
    } catch (navError: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw navError;
      }
      const detail = navError instanceof Error ? navError.message : String(navError);
      if (!CLOSED_TARGET_RE.test(detail)) {
        highIssues.push(
          `${safeRoute} [API 503 chaos]: page load/reload crashed (${sanitizeSingleLineForTerminal(detail)})`,
        );
      }
    } finally {
      page.off('pageerror', onPageError);
      if (!page.isClosed()) {
        await page.unrouteAll({ behavior: 'ignoreErrors' });
      }
    }

    return highIssues;
  });
}

export const mobileAndNetworkChaosCheck: CheckPlugin = {
  id: 'browser/mobile-and-network-chaos',
  name: 'Mobile Responsiveness & API 503 Chaos Check',
  category: 'browser',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/mobile-and-network-chaos', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const chaosRoutes = routes.slice(0, MAX_NETWORK_CHAOS_ROUTES);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;
    const knownApiPaths = buildKnownApiPathnameSet(ctx);

    const allHighIssues: string[] = [];
    const allMediumIssues: string[] = [];
    const affectedRoutes = new Set<string>();

    for (const route of routes) {
      throwIfAborted(ctx.signal, 'Mobile and network chaos check aborted.');
      const outcome = await measureMobileHorizontalOverflow(
        ctx,
        requirement.localUrl,
        targetOrigin,
        route,
      );
      if (outcome.highIssues.length > 0 || outcome.mediumIssues.length > 0) {
        affectedRoutes.add(sanitizeForTerminal(route));
      }
      allHighIssues.push(...outcome.highIssues);
      allMediumIssues.push(...outcome.mediumIssues);
    }

    for (const route of chaosRoutes) {
      throwIfAborted(ctx.signal, 'Mobile and network chaos check aborted.');
      const chaosCrashes = await testApi503Resilience(
        ctx,
        requirement.localUrl,
        targetOrigin,
        knownApiPaths,
        route,
      );
      if (chaosCrashes.length > 0) {
        affectedRoutes.add(sanitizeForTerminal(route));
        allHighIssues.push(...chaosCrashes);
      }
    }

    const uniqueHighIssues = Array.from(new Set(allHighIssues));
    const uniqueMediumIssues = Array.from(new Set(allMediumIssues));
    const combined = [...uniqueHighIssues, ...uniqueMediumIssues];
    if (combined.length === 0) {
      return {
        id: 'browser/mobile-and-network-chaos',
        passed: true,
        severity: 'info',
        summary: `Verified mobile layout (390x844) across ${String(routes.length)} route(s) and API 503 outage resilience across ${String(chaosRoutes.length)} route(s) with zero issues.`,
        evidence: withAlreadyReportedNote(
          ctx,
          MOBILE_CHAOS_CHECK_ID,
          `Mobile routes: ${routes.map(sanitizeForTerminal).join(', ')} | API 503 routes: ${chaosRoutes.map(sanitizeForTerminal).join(', ')}`,
        ),
        durationMs: elapsedMs(startedAt),
      };
    }

    const severity = uniqueHighIssues.length > 0 ? 'high' : 'medium';
    return {
      id: 'browser/mobile-and-network-chaos',
      passed: false,
      severity,
      summary: `Detected ${String(combined.length)} mobile layout or API-503 failure(s) across ${String(affectedRoutes.size)} route(s).`,
      evidence: withAlreadyReportedNote(ctx, MOBILE_CHAOS_CHECK_ID, combined.slice(0, 20).join('\n')),
      ...(affectedRoutes.size > 0 ? { affectedTarget: Array.from(affectedRoutes).join(', ') } : {}),
      fixHint:
        'Prevent horizontal overflow on 390px viewports (max-width: 100%, responsive tables/containers), check response.ok before parsing JSON, and wrap async UI state in error fallbacks.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
