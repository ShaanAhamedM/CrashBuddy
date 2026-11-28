import type { Response, Route } from 'playwright';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';

const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;
const MAX_NETWORK_CHAOS_ROUTES = 3;

interface BrowserViewportGlobal {
  readonly innerWidth?: number;
  readonly document?: {
    readonly documentElement?: {
      readonly scrollWidth?: number;
    } | null;
  };
}

interface MobileViewportMetrics {
  readonly scrollWidth: number;
  readonly innerWidth: number;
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
  return withIsolatedPage(
    ctx,
    async (page) => {
      const highIssues: string[] = [];
      const mediumIssues: string[] = [];

      page.on('pageerror', (error: Error) => {
        highIssues.push(`${route} [mobile 390x844]: uncaught JS error (${sanitizeForTerminal(error.message)})`);
      });

      page.on('response', (res: Response) => {
        try {
          const resUrl = new URL(res.url());
          if (
            resUrl.origin === targetOrigin &&
            res.status() >= 500 &&
            !isRouteIgnored(resUrl.pathname, ctx.ignoredRoutes)
          ) {
            highIssues.push(
              `${route} [mobile 390x844]: HTTP ${String(res.status())} from ${sanitizeForTerminal(resUrl.pathname)}`,
            );
          }
        } catch (urlError: unknown) {
          void urlError;
        }
      });

      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      try {
        await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      } catch (navError: unknown) {
        const detail = navError instanceof Error ? navError.message : String(navError);
        highIssues.push(`${route} [mobile 390x844]: navigation failed (${sanitizeForTerminal(detail)})`);
        return { highIssues, mediumIssues };
      }

      await waitForNetworkIdleBounded(page, 2_500);
      await page.waitForTimeout(150);

      const metrics: MobileViewportMetrics = await page.evaluate(() => {
        const scope = globalThis as unknown as BrowserViewportGlobal;
        const innerWidth = typeof scope.innerWidth === 'number' ? scope.innerWidth : 390;
        const scrollWidth =
          typeof scope.document?.documentElement?.scrollWidth === 'number'
            ? scope.document.documentElement.scrollWidth
            : innerWidth;
        return { scrollWidth, innerWidth };
      });

      const effectiveViewportWidth = Math.min(metrics.innerWidth, MOBILE_VIEWPORT.width);
      if (metrics.scrollWidth > effectiveViewportWidth + 1) {
        mediumIssues.push(
          `${route} [mobile 390x844]: horizontal layout overflow (scrollWidth=${String(metrics.scrollWidth)}px > viewportWidth=${String(effectiveViewportWidth)}px)`,
        );
      }

      return { highIssues, mediumIssues };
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
  route: string,
): Promise<readonly string[]> {
  return withIsolatedPage(ctx, async (page) => {
    const highIssues: string[] = [];

    page.on('pageerror', (error: Error) => {
      highIssues.push(
        `${route} [API 503 chaos]: unhandled frontend crash (${sanitizeForTerminal(error.message)})`,
      );
    });

    await page.route('**/api/**', async (routeHandler: Route) => {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(routeHandler.request().url());
      } catch (urlError: unknown) {
        void urlError;
        await routeHandler.continue();
        return;
      }

      if (parsedUrl.origin !== targetOrigin || isRouteIgnored(parsedUrl.pathname, ctx.ignoredRoutes)) {
        await routeHandler.continue();
        return;
      }

      await routeHandler.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Service Unavailable (CrashTest API 503 chaos injection)' }),
      });
    });

    const targetUrl = resolveSafeProbeUrl(baseUrl, route);
    try {
      await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      await waitForNetworkIdleBounded(page, 1_500);
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 10_000 });
      await waitForNetworkIdleBounded(page, 1_500);
      await page.waitForTimeout(200);
    } catch (navError: unknown) {
      const detail = navError instanceof Error ? navError.message : String(navError);
      if (!/Target page, context or browser has been closed/i.test(detail)) {
        highIssues.push(`${route} [API 503 chaos]: page load/reload crashed (${sanitizeForTerminal(detail)})`);
      }
    } finally {
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }

    return highIssues;
  });
}

export const mobileAndNetworkChaosCheck: CheckPlugin = {
  id: 'browser/mobile-and-network-chaos',
  name: 'Mobile Responsiveness & API 503 Chaos Check',
  category: 'browser',

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/mobile-and-network-chaos', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const chaosRoutes = routes.slice(0, MAX_NETWORK_CHAOS_ROUTES);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;

    const allHighIssues: string[] = [];
    const allMediumIssues: string[] = [];
    const affectedRoutes = new Set<string>();

    for (const route of routes) {
      const outcome = await measureMobileHorizontalOverflow(ctx, requirement.localUrl, targetOrigin, route);
      if (outcome.highIssues.length > 0 || outcome.mediumIssues.length > 0) {
        affectedRoutes.add(route);
      }
      allHighIssues.push(...outcome.highIssues);
      allMediumIssues.push(...outcome.mediumIssues);
    }

    for (const route of chaosRoutes) {
      const chaosCrashes = await testApi503Resilience(ctx, requirement.localUrl, targetOrigin, route);
      if (chaosCrashes.length > 0) {
        affectedRoutes.add(route);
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
        evidence: `Mobile routes: ${routes.join(', ')} | API 503 routes: ${chaosRoutes.join(', ')}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const severity = uniqueHighIssues.length > 0 ? 'high' : 'medium';
    return {
      id: 'browser/mobile-and-network-chaos',
      passed: false,
      severity,
      summary: `Detected ${String(combined.length)} mobile layout or API-503 failure(s) across ${String(affectedRoutes.size)} route(s).`,
      evidence: combined.slice(0, 20).join('\n'),
      ...(affectedRoutes.size > 0 ? { affectedTarget: Array.from(affectedRoutes).join(', ') } : {}),
      fixHint:
        'Prevent horizontal overflow on 390px viewports (max-width: 100%, responsive tables/containers), check response.ok before parsing JSON, and wrap async UI state in error fallbacks.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
