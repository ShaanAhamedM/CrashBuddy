import {
  chromium,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Page,
} from 'playwright';
import { createAbortError, isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { writeScrubbedWarning } from '../../core/warnings.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';
import { registerShutdownHook, waitWithTimeout } from '../../harness/process-tree.js';
import type { AuthConfig } from '../../types/auth.js';
import type { CheckContext, CheckResult } from '../../types/check.js';
import { elapsedMs, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

// Slow or busy laptops can take well over 5 s to shut Chromium down cleanly.
const BROWSER_CLOSE_TIMEOUT_MS = 15_000;
const CONTEXT_CLOSE_TIMEOUT_MS = 5_000;
const DEFAULT_PAGE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_PUBLIC_ROUTES = 15;
const BROWSER_ABORT_MESSAGE = 'Browser check operation aborted by caller signal.';

const EXCLUDED_PUBLIC_SEGMENT_RE = /^(?:admin|admins|admin[-_].*|.*[-_]admin|internal|ops|staff)$/i;

/**
 * Shared Playwright Chromium session that reuses one headless browser process
 * while isolating each audit action in a disposable BrowserContext.
 */
export interface BrowserSession {
  /** Runs `fn` inside a fresh BrowserContext + Page that is guaranteed to close. */
  withPage<T>(
    fn: (page: Page) => Promise<T>,
    contextOptions?: BrowserContextOptions,
    signal?: AbortSignal,
    auth?: AuthConfig,
  ): Promise<T>;
  /**
   * Starts Chromium now instead of at the first page, so a missing browser is found once, up front.
   * Rejects with a {@link BrowserLaunchError} when Chromium cannot start.
   */
  start(signal?: AbortSignal): Promise<void>;
  /**
   * Records that `checkId` saw the uncaught page error `errorKey`. Returns the id of the EARLIER check
   * that already reported the same error (the caller should then not report it again), or undefined
   * when this check is the first (or the same check) to report it.
   */
  claimPageError(errorKey: string, checkId: string): string | undefined;
  /** Returns, and clears, the "already reported by ..." note for errors `checkId` skipped. */
  takeAlreadyReportedNote(checkId: string): string | undefined;
  /** Closes all active contexts, stops the Chromium browser, and unregisters shutdown hooks. */
  close(): Promise<void>;
}

export type BrowserTargetRequirement =
  | { readonly ok: true; readonly localUrl: string }
  | { readonly ok: false; readonly skippedResult: CheckResult };

/** Parses a URL safely without throwing, returning undefined for non-URL strings. */
export function parseUrlOrUndefined(raw: string): URL | undefined {
  if (!URL.canParse(raw)) {
    return undefined;
  }
  return new URL(raw);
}

/** The command that downloads the browser CrashBuddy drives. */
const BROWSER_INSTALL_COMMAND = 'npx playwright install chromium';

const MAX_LAUNCH_DETAIL_CHARS = 200;

/** Chromium could not start on this computer. This is never a problem with the app being tested. */
export class BrowserLaunchError extends Error {
  /** One plain sentence saying why, with the command that fixes it when there is one. */
  readonly reason: string;

  constructor(reason: string, cause: unknown) {
    super(`Headless Chromium could not be launched: ${reason}`, { cause });
    this.name = 'BrowserLaunchError';
    this.reason = reason;
  }
}

/** Turns Playwright's long launch error into one sentence a first-time user can act on. */
export function explainBrowserLaunchFailure(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  // Checked first: this message also says "playwright install", but the fix is different.
  if (/missing dependencies|install-deps/i.test(detail)) {
    return 'Chromium is installed, but this computer is missing system libraries it needs. Run "npx playwright install-deps chromium", then run CrashBuddy again.';
  }
  if (/executable doesn't exist|playwright install|download new browsers/i.test(detail)) {
    return `the Chromium test browser is not installed. Run "${BROWSER_INSTALL_COMMAND}" once, then run CrashBuddy again.`;
  }
  const firstLine = (
    detail.split(/\r?\n/).find((line) => line.trim() !== '') ?? 'unknown error'
  ).trim();
  const shortLine =
    firstLine.length > MAX_LAUNCH_DETAIL_CHARS
      ? `${firstLine.slice(0, MAX_LAUNCH_DETAIL_CHARS)}...`
      : firstLine;
  return `Chromium could not start (${shortLine}). If this keeps happening, run "${BROWSER_INSTALL_COMMAND}" again.`;
}

function attachDialogAutoDismiss(page: Page, auth?: AuthConfig): void {
  page.on('dialog', (dialog) => {
    void dialog.dismiss().catch((dialogError: unknown) => {
      const detail = dialogError instanceof Error ? dialogError.message : String(dialogError);
      if (
        !page.isClosed() &&
        !/already handled|target page, context or browser has been closed/i.test(detail)
      ) {
        writeScrubbedWarning(`Warning: failed to dismiss dialog: ${detail}`, auth);
      }
    });
  });
}

async function closeContextSafely(context: BrowserContext): Promise<void> {
  const closedInTime = await waitWithTimeout(context.close(), CONTEXT_CLOSE_TIMEOUT_MS);
  if (!closedInTime) {
    throw new Error(`Timed out after ${String(CONTEXT_CLOSE_TIMEOUT_MS)}ms closing Playwright BrowserContext.`);
  }
}

/**
 * Races an async Playwright setup step (`launch`, `newContext`, `newPage`) against an optional
 * AbortSignal. Necessary because calling `context.close()` while `context.newPage()` is still in
 * flight can leave Playwright's `newPage()` promise permanently unsettled.
 */
async function raceWithSignal<T>(
  operation: Promise<T>,
  signal: AbortSignal | undefined,
  fallbackMessage: string,
): Promise<T> {
  if (signal === undefined) {
    return operation;
  }
  throwIfAborted(signal, fallbackMessage);

  return new Promise<T>((resolveOp, rejectOp) => {
    let settled = false;

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectOp(createAbortError(signal, fallbackMessage));
    };

    signal.addEventListener('abort', onAbort, { once: true });

    operation.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolveOp(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        rejectOp(error);
      },
    );
  });
}

async function runWithCleanup<T>(
  action: () => Promise<T>,
  cleanup: () => Promise<void>,
  cleanupLabel: string,
  auth?: AuthConfig,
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
        writeScrubbedWarning(`Warning: ${cleanupLabel} cleanup failed: ${detail}`, auth);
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
 * Integrates with the unified process-wide shutdown coordinator so SIGINT/SIGTERM/SIGHUP
 * waits for both the local server and Chromium to shut down cleanly.
 */
export function createBrowserSession(sessionAuth?: AuthConfig): BrowserSession {
  let browserPromise: Promise<Browser> | undefined;
  let closingPromise: Promise<void> | undefined;
  let unregisterShutdown: (() => void) | undefined;
  let closed = false;
  const pageErrorOwners = new Map<string, string>();
  const skippedPageErrors = new Map<string, Map<string, number>>();
  const activeContexts = new Set<BrowserContext>();

  function detachShutdownHook(): void {
    if (unregisterShutdown !== undefined) {
      unregisterShutdown();
      unregisterShutdown = undefined;
    }
  }

  function attachShutdownHook(): void {
    if (unregisterShutdown !== undefined) {
      return;
    }
    unregisterShutdown = registerShutdownHook({
      stop: async () => {
        try {
          await close();
        } catch (closeError: unknown) {
          const detail = closeError instanceof Error ? closeError.message : String(closeError);
          writeScrubbedWarning(`Warning: Chromium shutdown hook failed: ${detail}`, sessionAuth);
        }
      },
      forceKillSync: () => {
        // Synchronous exit hook: mark closed so no new contexts launch and initiate best-effort close.
        closed = true;
        detachShutdownHook();
        if (browserPromise !== undefined) {
          void browserPromise
            .then((browser) => (browser.isConnected() ? browser.close() : undefined))
            .catch((err: unknown) => {
              const detail = err instanceof Error ? err.message : String(err);
              writeScrubbedWarning(
                `Warning: synchronous Chromium exit cleanup error: ${detail}`,
                sessionAuth,
              );
            });
        }
      },
    });
  }

  async function getBrowser(): Promise<Browser> {
    if (closed) {
      throw new Error('Browser session has already been closed.');
    }
    if (browserPromise === undefined) {
      attachShutdownHook();
      browserPromise = chromium
        .launch({
          headless: true,
          handleSIGINT: false,
          handleSIGTERM: false,
          handleSIGHUP: false,
        })
        .then((launchedBrowser) => {
          // If Chromium dies mid-run, forget it so the next page request launches a fresh one
          // instead of failing every remaining browser check with "browser has been closed".
          launchedBrowser.on('disconnected', () => {
            if (!closed) {
              browserPromise = undefined;
            }
          });
          return launchedBrowser;
        })
        .catch((error: unknown) => {
          browserPromise = undefined;
          detachShutdownHook();
          throw new BrowserLaunchError(explainBrowserLaunchFailure(error), error);
        });
    }
    return browserPromise;
  }

  async function close(): Promise<void> {
    if (closingPromise !== undefined) {
      return closingPromise;
    }

    closed = true;
    detachShutdownHook();

    const activeBrowserPromise = browserPromise;
    browserPromise = undefined;

    if (activeBrowserPromise === undefined) {
      return;
    }

    closingPromise = (async () => {
      // Close any still-open BrowserContexts before tearing down the browser process.
      const lingeringContexts = Array.from(activeContexts);
      activeContexts.clear();
      if (lingeringContexts.length > 0) {
        await Promise.allSettled(lingeringContexts.map((ctx) => closeContextSafely(ctx)));
      }

      let browser: Browser | undefined;
      try {
        browser = await activeBrowserPromise;
      } catch (launchError: unknown) {
        const detail = launchError instanceof Error ? launchError.message : String(launchError);
        writeScrubbedWarning(
          `Warning: Chromium failed during startup cleanup: ${detail}`,
          sessionAuth,
        );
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
    signal?: AbortSignal,
    auth?: AuthConfig,
  ): Promise<T> {
    const effectiveAuth = auth ?? sessionAuth;
    throwIfAborted(signal, BROWSER_ABORT_MESSAGE);

    const browser = await raceWithSignal(getBrowser(), signal, BROWSER_ABORT_MESSAGE);
    throwIfAborted(signal, BROWSER_ABORT_MESSAGE);
    if (closed) {
      throw new Error('Browser session was closed before creating a BrowserContext.');
    }

    const contextPromise =
      contextOptions !== undefined ? browser.newContext(contextOptions) : browser.newContext();
    let context: BrowserContext;
    try {
      context = await raceWithSignal(contextPromise, signal, BROWSER_ABORT_MESSAGE);
    } catch (contextErr: unknown) {
      if (isSignalAborted(signal)) {
        void contextPromise.then(
          (lateContext) =>
            closeContextSafely(lateContext).catch((closeErr: unknown) => {
              const detail = closeErr instanceof Error ? closeErr.message : String(closeErr);
              if (!/target page, context or browser has been closed/i.test(detail)) {
                writeScrubbedWarning(
                  `Warning: failed to close late BrowserContext after abort: ${detail}`,
                  effectiveAuth,
                );
              }
            }),
          (lateErr: unknown) => {
            const detail = lateErr instanceof Error ? lateErr.message : String(lateErr);
            if (!/target page, context or browser has been closed/i.test(detail)) {
              writeScrubbedWarning(
                `Warning: BrowserContext creation failed after abort: ${detail}`,
                effectiveAuth,
              );
            }
          },
        );
      }
      throw contextErr;
    }

    if (closed || isSignalAborted(signal)) {
      await closeContextSafely(context);
      throwIfAborted(signal, BROWSER_ABORT_MESSAGE);
      throw new Error('Browser session was closed while creating a BrowserContext.');
    }

    activeContexts.add(context);
    let closeContextPromise: Promise<void> | undefined;
    const ensureContextClosed = (): Promise<void> => {
      activeContexts.delete(context);
      if (closeContextPromise === undefined) {
        closeContextPromise = closeContextSafely(context);
      }
      return closeContextPromise;
    };

    const onSignalAbort = (): void => {
      void ensureContextClosed().catch((abortCloseErr: unknown) => {
        const detail =
          abortCloseErr instanceof Error ? abortCloseErr.message : String(abortCloseErr);
        if (!/target page, context or browser has been closed/i.test(detail)) {
          writeScrubbedWarning(
            `Warning: failed to close BrowserContext on abort: ${detail}`,
            effectiveAuth,
          );
        }
      });
    };
    signal?.addEventListener('abort', onSignalAbort, { once: true });

    return runWithCleanup(
      async () => {
        try {
          const page = await raceWithSignal(context.newPage(), signal, BROWSER_ABORT_MESSAGE);
          page.setDefaultNavigationTimeout(DEFAULT_PAGE_TIMEOUT_MS);
          page.setDefaultTimeout(DEFAULT_PAGE_TIMEOUT_MS);
          attachDialogAutoDismiss(page, effectiveAuth);

          // Guard against unexpected popups (`window.open` / `target="_blank"`) that could open
          // unhandled alert dialogs and freeze context teardown.
          context.on('page', (popupPage: Page) => {
            if (popupPage === page) {
              return;
            }
            attachDialogAutoDismiss(popupPage, effectiveAuth);
            void popupPage.close().catch((popupError: unknown) => {
              const detail = popupError instanceof Error ? popupError.message : String(popupError);
              if (!/target page, context or browser has been closed/i.test(detail)) {
                writeScrubbedWarning(`Warning: failed to close popup page: ${detail}`, effectiveAuth);
              }
            });
          });

          const result = await fn(page);
          throwIfAborted(signal, BROWSER_ABORT_MESSAGE);
          return result;
        } catch (pageErr: unknown) {
          if (isSignalAborted(signal)) {
            throw createAbortError(signal, BROWSER_ABORT_MESSAGE);
          }
          throw pageErr;
        }
      },
      async () => {
        signal?.removeEventListener('abort', onSignalAbort);
        await ensureContextClosed();
      },
      'BrowserContext',
      effectiveAuth,
    );
  }

  async function start(signal?: AbortSignal): Promise<void> {
    await raceWithSignal(getBrowser(), signal, BROWSER_ABORT_MESSAGE);
  }

  function claimPageError(errorKey: string, checkId: string): string | undefined {
    const owner = pageErrorOwners.get(errorKey);
    if (owner === undefined) {
      pageErrorOwners.set(errorKey, checkId);
      return undefined;
    }
    if (owner === checkId) {
      return undefined;
    }
    const perOwner = skippedPageErrors.get(checkId) ?? new Map<string, number>();
    perOwner.set(owner, (perOwner.get(owner) ?? 0) + 1);
    skippedPageErrors.set(checkId, perOwner);
    return owner;
  }

  function takeAlreadyReportedNote(checkId: string): string | undefined {
    const perOwner = skippedPageErrors.get(checkId);
    skippedPageErrors.delete(checkId);
    if (perOwner === undefined || perOwner.size === 0) {
      return undefined;
    }
    return Array.from(
      perOwner,
      ([owner, count]) => `${String(count)} error(s) already reported by ${owner}`,
    ).join('; ');
  }

  return {
    withPage,
    start,
    claimPageError,
    takeAlreadyReportedNote,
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
  throwIfAborted(ctx.signal, BROWSER_ABORT_MESSAGE);

  if (ctx.browserSession !== undefined) {
    return ctx.browserSession.withPage(fn, contextOptions, ctx.signal, ctx.auth);
  }

  const ephemeralSession = createBrowserSession(ctx.auth);
  return runWithCleanup(
    async () => ephemeralSession.withPage(fn, contextOptions, ctx.signal, ctx.auth),
    async () => ephemeralSession.close(),
    'ephemeral BrowserSession',
    ctx.auth,
  );
}

/**
 * Verifies that browser checks are enabled (`--no-browser` not passed), that Chromium could start,
 * and that a target URL exists (`--no-server` not passed without `--url`).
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

  if (ctx.browserUnavailable !== undefined) {
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped: ${ctx.browserUnavailable}`,
        evidence: 'Chromium failed to start before the checks ran, so no browser check could run.',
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

function hasExcludedPublicSegment(urlPath: string): boolean {
  return urlPath
    .split('/')
    .filter((segment) => segment.length > 0)
    .some((segment) => EXCLUDED_PUBLIC_SEGMENT_RE.test(segment));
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
      hasExcludedPublicSegment(normalized) ||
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
    return compareOrdinal(a, b);
  });

  if (unique.length === 0 && !isRouteIgnored('/', ctx.ignoredRoutes)) {
    return ['/'];
  }

  return unique.slice(0, maxRoutes);
}

/**
 * Waits for network idle up to `timeoutMs`, tolerating timeout on pages with long-lived
 * connections (polling, SSE, WebSockets) so browser checks never hang.
 */
export async function waitForNetworkIdleBounded(page: Page, timeoutMs = 3_000): Promise<void> {
  if (page.isClosed()) {
    return;
  }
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

/**
 * True when an earlier browser check in this run already reported the same uncaught error on the
 * same route, so the calling check should skip it instead of blaming the same bug again.
 * Without a shared session (standalone use) nothing is ever skipped.
 */
export function isPageErrorAlreadyReported(
  ctx: CheckContext,
  checkId: string,
  route: string,
  message: string,
): boolean {
  if (ctx.browserSession === undefined) {
    return false;
  }
  return ctx.browserSession.claimPageError(`${route}\u0000${message}`, checkId) !== undefined;
}

/** Appends the "N error(s) already reported by <check>" line to a result's evidence. */
export function withAlreadyReportedNote(
  ctx: CheckContext,
  checkId: string,
  evidence: string,
): string {
  const note = ctx.browserSession?.takeAlreadyReportedNote(checkId);
  if (note === undefined) {
    return evidence;
  }
  return evidence === '' ? note : `${evidence}\n(${note})`;
}
