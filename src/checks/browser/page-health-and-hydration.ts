import type { ConsoleMessage, Page, Response } from 'playwright';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { isHydrationMismatchMessage } from './hydration-detector.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';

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

interface BrowserImageLike {
  readonly complete: boolean;
  readonly naturalWidth: number;
  getAttribute(name: string): string | null;
}

interface BrowserElementLike {
  getBoundingClientRect(): { readonly width: number; readonly height: number };
}

interface BrowserDomGlobal {
  readonly document?: {
    readonly body: {
      readonly innerText: string;
      querySelectorAll(selector: string): Iterable<BrowserElementLike>;
    } | null;
    querySelectorAll(selector: string): Iterable<BrowserImageLike>;
  };
}

async function inspectDomHealth(page: Page): Promise<{
  readonly brokenImages: readonly string[];
  readonly isBlankScreen: boolean;
}> {
  return page.evaluate(() => {
    const doc = (globalThis as unknown as BrowserDomGlobal).document;
    if (doc === undefined) {
      return { brokenImages: [], isBlankScreen: true };
    }

    const brokenImgs: string[] = [];
    for (const img of Array.from(doc.querySelectorAll('img'))) {
      const src = img.getAttribute('src');
      if (src !== null && src.trim() !== '' && img.complete && img.naturalWidth === 0) {
        brokenImgs.push(src.trim());
      }
    }

    const body = doc.body;
    if (body === null) {
      return { brokenImages: brokenImgs, isBlankScreen: true };
    }

    const bodyTextLength = body.innerText.trim().length;
    let visibleVisualElements = 0;
    for (const el of Array.from(body.querySelectorAll('img, svg, canvas, video, input, button'))) {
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
  });
}

async function auditSingleRouteHealth(
  ctx: CheckContext,
  baseUrl: string,
  targetOrigin: string,
  route: string,
): Promise<RouteHealthReport> {
  return withIsolatedPage(ctx, async (page) => {
    const hydrationErrors: string[] = [];
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const server5xxResponses: string[] = [];

    page.on('pageerror', (error: Error) => {
      const msg = sanitizeForTerminal(error.message);
      if (isHydrationMismatchMessage(error.message)) {
        hydrationErrors.push(msg);
      } else {
        pageErrors.push(msg);
      }
    });

    page.on('console', (msg: ConsoleMessage) => {
      if (msg.type() !== 'error') {
        return;
      }
      const rawText = msg.text();
      const safeText = sanitizeForTerminal(rawText);
      if (isHydrationMismatchMessage(rawText)) {
        hydrationErrors.push(safeText);
      } else {
        consoleErrors.push(safeText);
      }
    });

    page.on('response', (res: Response) => {
      try {
        const resUrl = new URL(res.url());
        if (
          resUrl.origin === targetOrigin &&
          res.status() >= 500 &&
          !isRouteIgnored(resUrl.pathname, ctx.ignoredRoutes)
        ) {
          server5xxResponses.push(`${String(res.status())} ${sanitizeForTerminal(resUrl.pathname)}`);
        }
      } catch (urlError: unknown) {
        void urlError;
      }
    });

    const targetUrl = resolveSafeProbeUrl(baseUrl, route);
    let documentStatus: number;

    try {
      const response = await page.goto(targetUrl.href, {
        waitUntil: 'domcontentloaded',
        timeout: 10_000,
      });
      documentStatus = response?.status() ?? 0;
    } catch (navError: unknown) {
      const detail = navError instanceof Error ? navError.message : String(navError);
      return {
        route,
        hydrationErrors,
        pageErrors,
        consoleErrors,
        brokenImages: [],
        server5xxResponses,
        isBlankScreen: false,
        navigationError: sanitizeForTerminal(detail),
      };
    }

    await waitForNetworkIdleBounded(page, 3_000);
    await page.waitForTimeout(250);

    const domHealth = await inspectDomHealth(page);

    return {
      route,
      hydrationErrors,
      pageErrors,
      consoleErrors,
      brokenImages: domHealth.brokenImages.map((src) => sanitizeForTerminal(src)),
      server5xxResponses,
      isBlankScreen: documentStatus === 200 && domHealth.isBlankScreen,
    };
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
        evidence: `Clean routes: ${routes.join(', ')}`,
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
      evidence: `${preview.join('\n')}${overflowNote}`,
      ...(affectedRoutes.length > 0 ? { affectedTarget: affectedRoutes.join(', ') } : {}),
      fixHint:
        'Ensure SSR and client initial renders produce identical markup (defer Date.now()/random values to useEffect), wrap client trees in Error Boundaries, verify all asset URLs exist in public/, and eliminate uncaught runtime errors.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
