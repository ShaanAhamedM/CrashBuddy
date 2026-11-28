import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from 'playwright';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { waitWithTimeout } from '../../harness/process-tree.js';
import type { CheckContext, CheckResult } from '../../types/check.js';
import { elapsedMs, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const BROWSER_CLOSE_TIMEOUT_MS = 5_000;
const CONTEXT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PUBLIC_ROUTES = 15;
const ADMIN_ROUTE_PATTERN = /^\/(?:admin|internal|ops|staff)(?:\/|$)/i;

/**
 * Shared Playwright Chromium session that reuses one headless browser process
 * while isolating each audit action in a disposable BrowserContext.
 */
export interface BrowserSession {
  /** Runs `fn` inside a fresh BrowserContext + Page that is guaranteed to close. */
  withPage<T>(fn: (page: Page) => Promise<T>, contextOptions?: BrowserContextOptions): Promise<T>;
  /** Closes the underlying Chromium browser process and detaches signal handlers. */
  close(): Promise<void>;
}

export type BrowserTargetRequirement =
  | { readonly ok: true; readonly localUrl: string }
  | { readonly ok: false; readonly skippedResult: CheckResult };

function buildMissingChromiumError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  if (/executable doesn't exist|playwright install|please run the following command|failed to launch/i.test(detail)) {
    return new Error(
      `Playwright Chromium browser could not be launched. Run "npx playwright install chromium" and retry. Cause: ${detail}`,
      { cause: error },
    );
  }
  return new Error(`Failed to launch headless Chromium: ${detail}`, { cause: error });
}

async function closeContextSafely(context: BrowserContext): Promise<void> {
  const closedInTime = await waitWithTimeout(context.close(), CONTEXT_CLOSE_TIMEOUT_MS);
  if (!closedInTime) {
    throw new Error(`Timed out after ${String(CONTEXT_CLOSE_TIMEOUT_MS)}ms closing Playwright BrowserContext.`);
  }
}

async function runWithCleanup<T>(
  action: () => Promise<T>,
  cleanup: () => Promise<void>,
  cleanupLabel: string,
): Promise<T> {
  let outcome: { ok: true; value: T } | { ok: false; error: unknown } = {
    ok: false,
    error: new Error(`Unexpected missing result during ${cleanupLabel}.`),
  };

  try {
    outcome = { ok: true, value: await action() };
  } catch (error: unknown) {
    outcome = { ok: false, error };
  } finally {
    try {
      await cleanup();
    } catch (closeError: unknown) {
      if (outcome.ok) {
        outcome = { ok: false, error: closeError };
      } else {
        const detail = closeError instanceof Error ? closeError.message : String(closeError);
        process.stderr.write(`Warning: ${cleanupLabel} cleanup failed: ${sanitizeForTerminal(detail)}\n`);
      }
    }
  }

  if (!outcome.ok) {
    throw outcome.error;
  }
  return outcome.value;
}

/**
 * Creates a lazy, leak-proof Chromium session reused across browser checks in one CLI run.
 */
export function createBrowserSession(): BrowserSession {
  let browserPromise: Promise<Browser> | undefined;
  let closingPromise: Promise<void> | undefined;
  let closed = false;
  let handlersAttached = false;

  const onSignal = (signal: NodeJS.Signals): void => {
    unregisterHandlers();
    void close().finally(() => {
      if (process.listenerCount(signal) === 0) {
        try {
          process.kill(process.pid, signal);
        } catch (killError: unknown) {
          const detail = killError instanceof Error ? killError.message : String(killError);
          process.stderr.write(`Warning: failed to re-emit ${signal}: ${sanitizeForTerminal(detail)}\n`);
        }
      }
    });
  };

  const onExit = (): void => {
    unregisterHandlers();
    void close();
  };

  const onSigInt = (): void => {
    onSignal('SIGINT');
  };
  const onSigTerm = (): void => {
    onSignal('SIGTERM');
  };
  const onSigHup = (): void => {
    onSignal('SIGHUP');
  };

  function registerHandlers(): void {
    if (handlersAttached) {
      return;
    }
    handlersAttached = true;
    process.once('SIGINT', onSigInt);
    process.once('SIGTERM', onSigTerm);
    process.once('SIGHUP', onSigHup);
    process.once('exit', onExit);
  }

  function unregisterHandlers(): void {
    if (!handlersAttached) {
      return;
    }
    handlersAttached = false;
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    process.off('SIGHUP', onSigHup);
    process.off('exit', onExit);
  }

  async function getBrowser(): Promise<Browser> {
    if (closed) {
      throw new Error('Browser session has already been closed.');
    }
    if (browserPromise === undefined) {
      registerHandlers();
      browserPromise = chromium
        .launch({
          headless: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
        })
        .catch((error: unknown) => {
          browserPromise = undefined;
          unregisterHandlers();
          throw buildMissingChromiumError(error);
        });
    }
    return browserPromise;
  }

  async function close(): Promise<void> {
    if (closingPromise !== undefined) {
      return closingPromise;
    }

    closed = true;
    unregisterHandlers();

    const activeBrowserPromise = browserPromise;
    browserPromise = undefined;

    if (activeBrowserPromise === undefined) {
      return;
    }

    closingPromise = (async () => {
      let browser: Browser | undefined;
      try {
        browser = await activeBrowserPromise;
      } catch (launchError: unknown) {
        const detail = launchError instanceof Error ? launchError.message : String(launchError);
        process.stderr.write(`Warning: Chromium failed during startup cleanup: ${sanitizeForTerminal(detail)}\n`);
        return;
      }

      if (browser.isConnected()) {
        const closedInTime = await waitWithTimeout(browser.close(), BROWSER_CLOSE_TIMEOUT_MS);
        if (!closedInTime) {
          throw new Error(`Timed out after ${String(BROWSER_CLOSE_TIMEOUT_MS)}ms closing Chromium browser.`);
        }
      }
    })();

    return closingPromise;
  }

  async function withPage<T>(
    fn: (page: Page) => Promise<T>,
    contextOptions?: BrowserContextOptions,
  ): Promise<T> {
    const browser = await getBrowser();
    const context =
      contextOptions !== undefined ? await browser.newContext(contextOptions) : await browser.newContext();

    return runWithCleanup(
      async () => {
        const page = await context.newPage();
        page.setDefaultNavigationTimeout(DEFAULT_PAGE_TIMEOUT_MS);
        page.setDefaultTimeout(DEFAULT_PAGE_TIMEOUT_MS);
        page.on('dialog', (dialog) => {
          void dialog.dismiss().catch((dialogError: unknown) => {
            if (!page.isClosed()) {
              const detail = dialogError instanceof Error ? dialogError.message : String(dialogError);
              process.stderr.write(`Warning: failed to dismiss dialog: ${sanitizeForTerminal(detail)}\n`);
            }
          });
        });

        return fn(page);
      },
      async () => {
        await closeContextSafely(context);
      },
      'BrowserContext',
    );
  }

  return {
    withPage,
    close,
  };
}

/**
 * Runs a browser check callback with the shared `ctx.browserSession` or an
 * ephemeral session when called standalone (e.g., direct unit tests).
 */
export async function withIsolatedPage<T>(
  ctx: CheckContext,
  fn: (page: Page) => Promise<T>,
  contextOptions?: BrowserContextOptions,
): Promise<T> {
  if (ctx.browserSession !== undefined) {
    return ctx.browserSession.withPage(fn, contextOptions);
  }

  const ephemeralSession = createBrowserSession();
  return runWithCleanup(
    async () => ephemeralSession.withPage(fn, contextOptions),
    async () => ephemeralSession.close(),
    'ephemeral BrowserSession',
  );
}

/**
 * Verifies that browser checks are enabled (`--no-browser` not passed) and that
 * a target URL exists (`--no-server` not passed without `--url`).
 */
export function requireBrowserTarget(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): BrowserTargetRequirement {
  if (ctx.skipBrowser === true) {
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped: browser checks disabled via --no-browser.',
        evidence: 'ctx.skipBrowser is true (--no-browser).',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  const localReq = requireLocalUrl(ctx, checkId, startedAt);
  if (!localReq.ok) {
    return {
      ok: false,
      skippedResult: localReq.skippedResult,
    };
  }

  return { ok: true, localUrl: localReq.localUrl };
}

/**
 * Selects non-dynamic, non-ignored, non-admin public page routes for headless browser exploration.
 */
export function selectPublicPageRoutes(
  ctx: CheckContext,
  maxRoutes = DEFAULT_MAX_PUBLIC_ROUTES,
): readonly string[] {
  const candidates =
    ctx.discovery.pageRoutes.length > 0
      ? ctx.discovery.pageRoutes.filter((r) => !r.isDynamic).map((r) => r.urlPath)
      : ctx.discoveredRoutes;

  const unique: string[] = [];
  const seen = new Set<string>();

  for (const rawPath of candidates) {
    const normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
    if (
      normalized.includes('[') ||
      normalized === '/api' ||
      normalized.startsWith('/api/') ||
      ADMIN_ROUTE_PATTERN.test(normalized) ||
      isRouteIgnored(normalized, ctx.ignoredRoutes) ||
      seen.has(normalized)
    ) {
      continue;
    }
    seen.add(normalized);
    unique.push(normalized);
  }

  unique.sort((a, b) => {
    if (a === '/') return -1;
    if (b === '/') return 1;
    return a.localeCompare(b);
  });

  if (unique.length === 0 && !isRouteIgnored('/', ctx.ignoredRoutes)) {
    return ['/'];
  }

  return unique.slice(0, maxRoutes);
}

/**
 * Waits for network idle up to `timeoutMs`, tolerating timeout on pages with long-lived connections.
 */
export async function waitForNetworkIdleBounded(page: Page, timeoutMs = 3_000): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: timeoutMs });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    const isTimeout = error instanceof Error && error.name === 'TimeoutError';
    if (!isTimeout && !/timeout/i.test(message)) {
      throw error;
    }
  }
}

export { resolveSafeProbeUrl } from '../http-probe.js';
