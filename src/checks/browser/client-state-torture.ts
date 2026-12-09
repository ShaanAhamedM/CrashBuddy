import type { CDPSession, ConsoleMessage, Request, Response } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  sanitizeForTerminal,
  sanitizeSingleLineForTerminal,
} from '../../core/terminal-text.js';
import { writeScrubbedWarning } from '../../core/warnings.js';
import { waitWithTimeout } from '../../harness/process-tree.js';
import type { AuthConfig } from '../../types/auth.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRenderedPageBlank } from './blank-page.js';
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
const DEFAULT_SLOW_3G_LATENCY_MS = 400;
const DEFAULT_SLOW_3G_THROUGHPUT_BPS = 50 * 1024;
const DEFAULT_CPU_THROTTLE_RATE = 4;
const DEFAULT_ELEVATOR_NAV_TIMEOUT_MS = 20_000;
const DEFAULT_ELEVATOR_RENDER_WAIT_MS = 10_000;
const CDP_DETACH_TIMEOUT_MS = 3_000;
const CLOSED_TARGET_ERR_RE =
  /target page, context or browser has been closed|target closed|session closed|browser has been closed/i;

const ASSET_RESOURCE_TYPES = new Set(['document', 'script', 'stylesheet']);

/**
 * Overrides `Storage.prototype.setItem` (and any shadowed own `setItem` descriptor on
 * `localStorage` or `sessionStorage`) so every unguarded Web Storage write throws
 * a standard `DOMException(..., 'QuotaExceededError')`.
 */
export const STORAGE_QUOTA_INIT_SCRIPT = `(() => {
  const crashbuddyQuotaFull = function crashbuddyQuotaFull() {
    let storageKind = 'Storage';
    try {
      if (typeof window !== 'undefined' && this === window.sessionStorage) {
        storageKind = 'sessionStorage';
      } else if (typeof window !== 'undefined' && this === window.localStorage) {
        storageKind = 'localStorage';
      }
    } catch (storageErr) {
      if (!(storageErr instanceof DOMException && storageErr.name === 'SecurityError')) {
        throw storageErr;
      }
      storageKind = 'Storage';
    }
    throw new DOMException(storageKind + ': The quota has been exceeded.', 'QuotaExceededError');
  };

  if (typeof Storage !== 'undefined' && Storage.prototype) {
    Object.defineProperty(Storage.prototype, 'setItem', {
      value: crashbuddyQuotaFull,
      configurable: true,
      writable: true,
    });
  }

  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      const store = globalThis[name];
      if (store && Object.prototype.hasOwnProperty.call(store, 'setItem')) {
        Object.defineProperty(store, 'setItem', {
          value: crashbuddyQuotaFull,
          configurable: true,
          writable: true,
        });
      }
    } catch (storageErr) {
      if (!(storageErr instanceof DOMException && storageErr.name === 'SecurityError')) {
        throw storageErr;
      }
    }
  }
})();`;

export interface ClientStateTortureOptions {
  readonly slow3gLatencyMs?: number;
  readonly slow3gThroughputBps?: number;
  readonly cpuThrottleRate?: number;
  readonly elevatorNavTimeoutMs?: number;
  readonly elevatorRenderWaitMs?: number;
}

function isTimeoutError(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === 'TimeoutError' || /timeout/i.test(error.message);
  }
  return /timeout/i.test(String(error));
}

function formatErrorWithType(err: Error): string {
  const safeName = err.name.trim();
  const safeMsg = err.message.trim();
  if (safeName !== '' && safeName !== 'Error' && !safeMsg.includes(safeName)) {
    return `${safeName}: ${safeMsg}`;
  }
  return safeMsg !== '' ? safeMsg : safeName || 'UnknownError';
}

async function detachCdpSafely(cdp: CDPSession, auth?: AuthConfig): Promise<void> {
  try {
    const detachedInTime = await waitWithTimeout(cdp.detach(), CDP_DETACH_TIMEOUT_MS);
    if (!detachedInTime) {
      writeScrubbedWarning(
        `Warning: timed out after ${String(CDP_DETACH_TIMEOUT_MS)}ms detaching CDP session.`,
        auth,
      );
    }
  } catch (detachErr: unknown) {
    const detail = detachErr instanceof Error ? detachErr.message : String(detachErr);
    if (!CLOSED_TARGET_ERR_RE.test(detail)) {
      writeScrubbedWarning(`Warning: failed to detach CDP session cleanly: ${detail}`, auth);
    }
  }
}

/**
 * Loads the page once under normal conditions and records every uncaught error it throws anyway.
 * The torture runs then ignore those same errors, so a bug that exists on the plain page is not
 * blamed on the storage, timezone or throttling scenario.
 */
async function collectBaselinePageErrors(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
): Promise<ReadonlySet<string>> {
  return withIsolatedPage(ctx, async (page) => {
    const messages = new Set<string>();
    const onPageError = (err: Error): void => {
      messages.add(formatErrorWithType(err));
    };
    page.on('pageerror', onPageError);

    try {
      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      try {
        await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      } catch (navErr: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw navErr;
        }
        // A page that cannot even load normally is reported by the torture runs themselves.
        return messages;
      }
      await waitForNetworkIdleBounded(page, 2_500);
      await page.waitForTimeout(200);
    } finally {
      page.off('pageerror', onPageError);
    }
    return messages;
  });
}

async function runStorageQuotaBomb(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
  baselineErrors: ReadonlySet<string>,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const issues: string[] = [];

    const onPageError = (err: Error): void => {
      if (!isHydrationMismatchMessage(err.message) && !baselineErrors.has(formatErrorWithType(err))) {
        issues.push(
          `${safeRoute} [Storage QuotaFull]: uncaught error (${sanitizeSingleLineForTerminal(formatErrorWithType(err))})`,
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
        if (isSignalAborted(ctx.signal)) {
          throw navErr;
        }
        const detail = navErr instanceof Error ? navErr.message : String(navErr);
        issues.push(
          `${safeRoute} [Storage QuotaFull]: navigation crashed (${sanitizeSingleLineForTerminal(detail)})`,
        );
        return issues;
      }

      await waitForNetworkIdleBounded(page, 2_500);
      await page.waitForTimeout(200);

      if (status === 200 && (await isRenderedPageBlank(page))) {
        issues.push(
          `${safeRoute} [Storage QuotaFull]: rendered a blank white screen when storage threw QuotaExceededError`,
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
  baselineErrors: ReadonlySet<string>,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(
    ctx,
    async (page) => {
      const issues: string[] = [];

      const onPageError = (err: Error): void => {
        // A hydration mismatch is the thing this scenario hunts for, so it is never excused as a baseline error.
        if (!isHydrationMismatchMessage(err.message) && baselineErrors.has(formatErrorWithType(err))) {
          return;
        }
        const tag = isHydrationMismatchMessage(err.message)
          ? 'React hydration mismatch'
          : 'uncaught JS error';
        issues.push(
          `${safeRoute} [tz=${timezoneId}]: ${tag} (${sanitizeSingleLineForTerminal(formatErrorWithType(err))})`,
        );
      };

      const onConsole = (msg: ConsoleMessage): void => {
        if (msg.type() !== 'error') {
          return;
        }
        const text = msg.text();
        if (isHydrationMismatchMessage(text)) {
          issues.push(
            `${safeRoute} [tz=${timezoneId}]: React hydration mismatch (${sanitizeSingleLineForTerminal(text)})`,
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
          if (isSignalAborted(ctx.signal)) {
            throw navErr;
          }
          const detail = navErr instanceof Error ? navErr.message : String(navErr);
          issues.push(
            `${safeRoute} [tz=${timezoneId}]: navigation crashed (${sanitizeSingleLineForTerminal(detail)})`,
          );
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

interface ResolvedElevatorConfig {
  readonly latencyMs: number;
  readonly throughputBps: number;
  readonly cpuThrottleRate: number;
  readonly navTimeoutMs: number;
  readonly renderWaitMs: number;
}

async function runElevatorModeTorture(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
  config: ResolvedElevatorConfig,
  baselineErrors: ReadonlySet<string>,
): Promise<readonly string[]> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const issues: string[] = [];
    const inflightAssets = new Set<Request>();
    const failedAssets: string[] = [];
    let mainDocResponseReceived = false;
    let mainDocStatus = 0;
    let tearingDown = false;

    page.setDefaultNavigationTimeout(config.navTimeoutMs);

    const onPageError = (err: Error): void => {
      if (!isHydrationMismatchMessage(err.message) && !baselineErrors.has(formatErrorWithType(err))) {
        issues.push(
          `${safeRoute} [Slow3G+4xCPU]: uncaught error (${sanitizeSingleLineForTerminal(formatErrorWithType(err))})`,
        );
      }
    };

    const onRequest = (req: Request): void => {
      if (ASSET_RESOURCE_TYPES.has(req.resourceType())) {
        inflightAssets.add(req);
      }
    };

    const onResponse = (res: Response): void => {
      const req = res.request();
      if (req.isNavigationRequest() && res.frame() === page.mainFrame()) {
        mainDocResponseReceived = true;
        mainDocStatus = res.status();
      }
      if (ASSET_RESOURCE_TYPES.has(req.resourceType()) && res.status() >= 400) {
        failedAssets.push(`HTTP ${res.status()} ${req.resourceType()}`);
      }
    };

    const onRequestFinished = (req: Request): void => {
      inflightAssets.delete(req);
    };

    const onRequestFailed = (req: Request): void => {
      inflightAssets.delete(req);
      if (ASSET_RESOURCE_TYPES.has(req.resourceType()) && !tearingDown && !isSignalAborted(ctx.signal)) {
        const failureText = req.failure()?.errorText ?? 'request failed';
        if (failureText !== 'net::ERR_ABORTED') {
          failedAssets.push(`${req.resourceType()} failed (${sanitizeForTerminal(failureText)})`);
        }
      }
    };

    page.on('pageerror', onPageError);
    page.on('request', onRequest);
    page.on('response', onResponse);
    page.on('requestfinished', onRequestFinished);
    page.on('requestfailed', onRequestFailed);

    let cdp: CDPSession | undefined;
    let cdpDetachPromise: Promise<void> | undefined;
    const ensureCdpDetached = (): Promise<void> => {
      if (cdp === undefined) {
        return Promise.resolve();
      }
      if (cdpDetachPromise === undefined) {
        cdpDetachPromise = detachCdpSafely(cdp, ctx.auth);
      }
      return cdpDetachPromise;
    };

    const onAbort = (): void => {
      tearingDown = true;
      void ensureCdpDetached();
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      cdp = await page.context().newCDPSession(page);
      throwIfAborted(ctx.signal, 'Browser client-state torture aborted by caller signal.');

      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', {
        offline: false,
        latency: config.latencyMs,
        downloadThroughput: config.throughputBps,
        uploadThroughput: config.throughputBps,
      });
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: config.cpuThrottleRate });

      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      let status = 0;
      try {
        const res = await page.goto(targetUrl.href, {
          waitUntil: 'domcontentloaded',
          timeout: config.navTimeoutMs,
        });
        status = res?.status() ?? mainDocStatus;
      } catch (navErr: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw navErr;
        }
        // Do not false-positive when a large valid HTTP 200 document or blocking bundle is still
        // actively transferring over Slow-3G with zero HTTP/network/JS errors.
        if (
          isTimeoutError(navErr) &&
          mainDocResponseReceived &&
          mainDocStatus === 200 &&
          inflightAssets.size > 0 &&
          failedAssets.length === 0 &&
          issues.length === 0
        ) {
          return issues;
        }
        const detail = navErr instanceof Error ? navErr.message : String(navErr);
        issues.push(
          `${safeRoute} [Slow3G+4xCPU]: throttled navigation failed (${sanitizeSingleLineForTerminal(detail)})`,
        );
        return issues;
      }

      await waitForNetworkIdleBounded(page, Math.min(1_500, config.renderWaitMs));

      // Adaptively wait for large valid JS/CSS bundles still transferring over Slow-3G to finish
      // rendering before evaluating whether the page rendered a blank white screen.
      const renderDeadline = performance.now() + config.renderWaitMs;
      let blank = status === 200 ? await isRenderedPageBlank(page) : false;

      while (blank && performance.now() < renderDeadline && !isSignalAborted(ctx.signal)) {
        if (inflightAssets.size === 0) {
          await page.waitForTimeout(250);
          blank = await isRenderedPageBlank(page);
          break;
        }
        await page.waitForTimeout(250);
        blank = await isRenderedPageBlank(page);
      }

      if (!blank && !isSignalAborted(ctx.signal)) {
        await page.waitForTimeout(200);
      }

      if (status === 200 && blank) {
        const validLargeBundleStillStreaming =
          inflightAssets.size > 0 && failedAssets.length === 0 && issues.length === 0;
        if (!validLargeBundleStillStreaming) {
          const failureSuffix =
            failedAssets.length > 0 ? ` (${failedAssets.slice(0, 3).join(', ')})` : '';
          issues.push(
            `${safeRoute} [Slow3G+4xCPU]: blank white screen under Slow-3G + 4x CPU throttling${failureSuffix}`,
          );
        }
      }
    } finally {
      tearingDown = true;
      ctx.signal?.removeEventListener('abort', onAbort);
      page.off('pageerror', onPageError);
      page.off('request', onRequest);
      page.off('response', onResponse);
      page.off('requestfinished', onRequestFinished);
      page.off('requestfailed', onRequestFailed);
      await ensureCdpDetached();
    }

    return issues;
  });
}

/**
 * Creates the browser client-state, extreme timezone, and Slow-3G + 4x CPU torture check
 * (`browser/client-state-torture`) with configurable throttling/timeout bounds.
 */
export function createClientStateTortureCheck(
  options: ClientStateTortureOptions = {},
): CheckPlugin {
  const elevatorConfig: ResolvedElevatorConfig = {
    latencyMs: options.slow3gLatencyMs ?? DEFAULT_SLOW_3G_LATENCY_MS,
    throughputBps: options.slow3gThroughputBps ?? DEFAULT_SLOW_3G_THROUGHPUT_BPS,
    cpuThrottleRate: options.cpuThrottleRate ?? DEFAULT_CPU_THROTTLE_RATE,
    navTimeoutMs: options.elevatorNavTimeoutMs ?? DEFAULT_ELEVATOR_NAV_TIMEOUT_MS,
    renderWaitMs: options.elevatorRenderWaitMs ?? DEFAULT_ELEVATOR_RENDER_WAIT_MS,
  };

  return {
    id: CHECK_ID,
    name: 'Browser Client-State, Timezone & Slow-3G Torture',
    category: 'browser',
    requiresServer: true,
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

      const baselineByRoute = new Map<string, ReadonlySet<string>>();

      for (const route of routes) {
        throwIfAborted(ctx.signal, 'Browser client-state torture aborted by caller signal.');
        const baselineErrors = await collectBaselinePageErrors(ctx, requirement.localUrl, route);
        baselineByRoute.set(route, baselineErrors);
        const quotaIssues = await runStorageQuotaBomb(ctx, requirement.localUrl, route, baselineErrors);
        if (quotaIssues.length > 0) {
          affectedRoutes.add(sanitizeForTerminal(route));
          issues.push(...quotaIssues);
        }

        for (const timezoneId of EXTREME_TIMEZONES) {
          throwIfAborted(ctx.signal, 'Browser client-state torture aborted by caller signal.');
          const tzIssues = await runTimezoneHydrationTrap(
            ctx,
            requirement.localUrl,
            route,
            timezoneId,
            baselineErrors,
          );
          if (tzIssues.length > 0) {
            affectedRoutes.add(sanitizeForTerminal(route));
            issues.push(...tzIssues);
          }
        }
      }

      for (const route of elevatorRoutes) {
        throwIfAborted(ctx.signal, 'Browser client-state torture aborted by caller signal.');
        const slowIssues = await runElevatorModeTorture(
          ctx,
          requirement.localUrl,
          route,
          elevatorConfig,
          baselineByRoute.get(route) ?? new Set<string>(),
        );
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
        summary: `Passed storage quota-full, extreme timezone (UTC+14/UTC-10), and Slow-3G + 4x CPU torture across ${routes.length} public page(s).`,
        evidence: `Storage/timezone routes: ${routes.map(sanitizeForTerminal).join(', ')} | Slow-3G routes: ${elevatorRoutes.map(sanitizeForTerminal).join(', ')}`,
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

/**
 * Tortures public frontend pages under localStorage/sessionStorage QuotaExceededError injection,
 * extreme timezone shifts (UTC+14 / UTC-10), and CDP Slow-3G + 4x CPU throttling.
 */
export const clientStateTortureCheck: CheckPlugin = createClientStateTortureCheck();
