import type { CDPSession, ConsoleMessage, Page } from 'playwright';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isHydrationMismatchMessage } from './hydration-detector.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';

const CHECK_ID = 'browser/client-state-torture';
const MAX_CLIENT_STATE_ROUTES = 5;
const MAX_ELEVATOR_MODE_ROUTES = 3;
const EXTREME_TIMEZONES = ['Pacific/Kiritimati', 'Pacific/Honolulu'] as const;
const SLOW_3G_LATENCY_MS = 400;
const SLOW_3G_THROUGHPUT_BPS = 50 * 1024;
const CPU_THROTTLE_RATE = 4;
const ELEVATOR_NAV_TIMEOUT_MS = 20_000;

const STORAGE_QUOTA_INIT_SCRIPT =
  "Storage.prototype.setItem = function crashtestQuotaFull() { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError'); };";

interface TortureElementLike {
  getBoundingClientRect(): { readonly width: number; readonly height: number };
}

interface TortureDomGlobal {
  readonly document?: {
    readonly body: {
      readonly innerText: string;
      querySelectorAll(selector: string): Iterable<TortureElementLike>;
    } | null;
  };
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

async function isRenderedPageBlank(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    function isDomGlobal(value: unknown): value is TortureDomGlobal {
      return typeof value === 'object' && value !== null && 'document' in value;
    }

    const root: unknown = globalThis;
    if (!isDomGlobal(root) || root.document === undefined || root.document.body === null) {
      return true;
    }

    const body = root.document.body;
    if (body.innerText.trim().length > 0) {
      return false;
    }

    for (const el of Array.from(body.querySelectorAll('img, svg, canvas, video, input, button'))) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return false;
      }
    }

    return true;
  });
}

function formatErrorWithType(err: Error): string {
  const safeName = err.name.trim();
  const safeMsg = err.message.trim();
  if (safeName !== '' && safeName !== 'Error' && !safeMsg.includes(safeName)) {
    return `${safeName}: ${safeMsg}`;
  }
  return safeMsg !== '' ? safeMsg : safeName || 'UnknownError';
}

async function runLocalStorageQuotaBomb(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const issues: string[] = [];

    const onPageError = (err: Error): void => {
      if (!isHydrationMismatchMessage(err.message)) {
        issues.push(
          `${safeRoute} [localStorage QuotaFull]: uncaught error (${sanitizeForTerminal(formatErrorWithType(err))})`,
        );
      }
    };
    page.on('pageerror', onPageError);

    try {
      await page.addInitScript({ content: STORAGE_QUOTA_INIT_SCRIPT });
      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      let status = 0;

      try {
        const res = await page.goto(targetUrl.href, {
          waitUntil: 'domcontentloaded',
          timeout: 10_000,
        });
        status = res?.status() ?? 0;
      } catch (navErr: unknown) {
        const detail = navErr instanceof Error ? navErr.message : String(navErr);
        issues.push(`${safeRoute} [localStorage QuotaFull]: navigation crashed (${sanitizeForTerminal(detail)})`);
        return issues;
      }

      await waitForNetworkIdleBounded(page, 2_500);
      await page.waitForTimeout(200);

      if (status === 200 && (await isRenderedPageBlank(page))) {
        issues.push(
          `${safeRoute} [localStorage QuotaFull]: rendered a blank white screen when storage threw QuotaExceededError`,
        );
      }
    } finally {
      page.off('pageerror', onPageError);
    }

    return issues;
  });
}

async function runTimezoneHydrationTrap(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
  timezoneId: string,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(
    ctx,
    async (page) => {
      const issues: string[] = [];

      const onPageError = (err: Error): void => {
        const tag = isHydrationMismatchMessage(err.message)
          ? 'React hydration mismatch'
          : 'uncaught JS error';
        issues.push(
          `${safeRoute} [tz=${timezoneId}]: ${tag} (${sanitizeForTerminal(err.message)})`,
        );
      };

      const onConsole = (msg: ConsoleMessage): void => {
        if (msg.type() !== 'error') {
          return;
        }
        const text = msg.text();
        if (isHydrationMismatchMessage(text)) {
          issues.push(
            `${safeRoute} [tz=${timezoneId}]: React hydration mismatch (${sanitizeForTerminal(text)})`,
          );
        }
      };

      page.on('pageerror', onPageError);
      page.on('console', onConsole);

      try {
        const targetUrl = resolveSafeProbeUrl(baseUrl, route);
        try {
          await page.goto(targetUrl.href, {
            waitUntil: 'domcontentloaded',
            timeout: 10_000,
          });
        } catch (navErr: unknown) {
          const detail = navErr instanceof Error ? navErr.message : String(navErr);
          issues.push(`${safeRoute} [tz=${timezoneId}]: navigation crashed (${sanitizeForTerminal(detail)})`);
          return issues;
        }

        await waitForNetworkIdleBounded(page, 2_500);
        await page.waitForTimeout(200);
      } finally {
        page.off('pageerror', onPageError);
        page.off('console', onConsole);
      }

      return issues;
    },
    { timezoneId },
  );
}

async function runElevatorModeTorture(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const issues: string[] = [];
    page.setDefaultNavigationTimeout(ELEVATOR_NAV_TIMEOUT_MS);

    const onPageError = (err: Error): void => {
      if (!isHydrationMismatchMessage(err.message)) {
        issues.push(
          `${safeRoute} [Slow3G+4xCPU]: uncaught error (${sanitizeForTerminal(err.message)})`,
        );
      }
    };
    page.on('pageerror', onPageError);

    let cdp: CDPSession | undefined;
    try {
      cdp = await page.context().newCDPSession(page);
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: SLOW_3G_LATENCY_MS,
        downloadThroughput: SLOW_3G_THROUGHPUT_BPS,
        uploadThroughput: SLOW_3G_THROUGHPUT_BPS,
      });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: CPU_THROTTLE_RATE });

      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      let status = 0;
      try {
        const res = await page.goto(targetUrl.href, {
          waitUntil: 'domcontentloaded',
          timeout: ELEVATOR_NAV_TIMEOUT_MS,
        });
        status = res?.status() ?? 0;
      } catch (navErr: unknown) {
        const detail = navErr instanceof Error ? navErr.message : String(navErr);
        issues.push(`${safeRoute} [Slow3G+4xCPU]: throttled navigation failed (${sanitizeForTerminal(detail)})`);
        return issues;
      }

      await waitForNetworkIdleBounded(page, 3_000);
      await page.waitForTimeout(250);

      if (status === 200 && (await isRenderedPageBlank(page))) {
        issues.push(`${safeRoute} [Slow3G+4xCPU]: blank white screen under Slow-3G + 4x CPU throttling`);
      }
    } finally {
      page.off('pageerror', onPageError);
      if (cdp !== undefined) {
        try {
          await cdp.detach();
        } catch (detachErr: unknown) {
          if (detachErr instanceof Error && !/target page, context or browser has been closed/i.test(detachErr.message)) {
            process.stderr.write(
              `Warning: failed to detach CDP session cleanly: ${sanitizeForTerminal(detachErr.message)}\n`,
            );
          }
        }
      }
    }

    return issues;
  });
}

/**
 * Tortures public frontend pages under localStorage QuotaExceededError injection,
 * extreme timezone shifts (UTC+14 / UTC-10), and CDP Slow-3G + 4x CPU throttling.
 */
export const clientStateTortureCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Browser Client-State, Timezone & Slow-3G Torture',
  category: 'browser',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, CHECK_ID, startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, MAX_CLIENT_STATE_ROUTES);
    const elevatorRoutes = routes.slice(0, MAX_ELEVATOR_MODE_ROUTES);

    const issues: string[] = [];
    const affectedRoutes = new Set<string>();

    for (const route of routes) {
      if (isSignalAborted(ctx.signal)) {
        throw new Error('Browser client-state torture aborted by caller signal.');
      }
      const quotaIssues = await runLocalStorageQuotaBomb(ctx, requirement.localUrl, route);
      if (quotaIssues.length > 0) {
        affectedRoutes.add(sanitizeForTerminal(route));
        issues.push(...quotaIssues);
      }

      for (const timezoneId of EXTREME_TIMEZONES) {
        if (isSignalAborted(ctx.signal)) {
          throw new Error('Browser client-state torture aborted by caller signal.');
        }
        const tzIssues = await runTimezoneHydrationTrap(
          ctx,
          requirement.localUrl,
          route,
          timezoneId,
        );
        if (tzIssues.length > 0) {
          affectedRoutes.add(sanitizeForTerminal(route));
          issues.push(...tzIssues);
        }
      }
    }

    for (const route of elevatorRoutes) {
      if (isSignalAborted(ctx.signal)) {
        throw new Error('Browser client-state torture aborted by caller signal.');
      }
      const slowIssues = await runElevatorModeTorture(ctx, requirement.localUrl, route);
      if (slowIssues.length > 0) {
        affectedRoutes.add(sanitizeForTerminal(route));
        issues.push(...slowIssues);
      }
    }

    const dedupedIssues = Array.from(new Set(issues));
    if (dedupedIssues.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Client-state, timezone, or slow-3G torture detected ${dedupedIssues.length} failure(s) across ${affectedRoutes.size} page(s).`,
        evidence: dedupedIssues.slice(0, 20).join('\n'),
        affectedTarget: Array.from(affectedRoutes).join(', '),
        fixHint:
          'Wrap every localStorage/sessionStorage call in try/catch for QuotaExceededError, format locale/timezones consistently or defer local time formatting until after hydration, and wrap client pages in Error Boundaries.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Passed localStorage quota-full, extreme timezone (UTC+14/UTC-10), and Slow-3G + 4x CPU torture across ${routes.length} public page(s).`,
      evidence: `Storage/timezone routes: ${routes.map(sanitizeForTerminal).join(', ')} | Slow-3G routes: ${elevatorRoutes.map(sanitizeForTerminal).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
