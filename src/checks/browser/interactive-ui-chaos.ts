import { createHash } from 'node:crypto';
import type { Locator, Page, Request, Response } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import {
  sanitizeForTerminal,
  sanitizeSingleLineForTerminal,
} from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  isPageErrorAlreadyReported,
  parseUrlOrUndefined,
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withAlreadyReportedNote,
  withIsolatedPage,
} from './launcher.js';

const INTERACTIVE_CHECK_ID = 'browser/interactive-ui-chaos';

const MAX_BUTTONS_PER_PAGE = 5;
const DESTRUCTIVE_BUTTON_RE =
  /\b(?:delete|remove|destroy|drop|purge|wipe|terminate|close\s+account|cancel\s+account|sign\s*out|log\s*out|logout|reset|revoke|unsubscribe|clear|deactivate|disconnect|archive|cancel\s+(?:subscription|plan|membership))\b/i;
const TRANSIENT_LOCATOR_ERROR_RE =
  /timeout|detached|not visible|not enabled|closed|strict mode violation|element is outside/i;
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface ButtonChaosOutcome {
  readonly clicksAttempted: number;
  readonly highIssues: readonly string[];
  readonly mediumIssues: readonly string[];
}

interface MutationRecord {
  readonly dedupeKey: string;
  readonly displayLabel: string;
}

async function readSafeButtonLabel(button: Locator): Promise<string | undefined> {
  try {
    const visible = await button.isVisible();
    if (!visible) {
      return undefined;
    }

    const [enabled, typeAttr, text, ariaLabel, titleAttr] = await Promise.all([
      button.isEnabled({ timeout: 1_000 }),
      button.getAttribute('type', { timeout: 1_000 }),
      button.textContent({ timeout: 1_000 }),
      button.getAttribute('aria-label', { timeout: 1_000 }),
      button.getAttribute('title', { timeout: 1_000 }),
    ]);

    if (!enabled || typeAttr?.toLowerCase() === 'reset') {
      return undefined;
    }

    const combinedLabel = `${text ?? ''} ${ariaLabel ?? ''} ${titleAttr ?? ''}`
      .replace(/\s+/g, ' ')
      .trim();
    if (DESTRUCTIVE_BUTTON_RE.test(combinedLabel)) {
      return undefined;
    }

    return combinedLabel.length > 0 ? combinedLabel : '[unlabeled button]';
  } catch (locatorError: unknown) {
    const detail = locatorError instanceof Error ? locatorError.message : String(locatorError);
    if (TRANSIENT_LOCATOR_ERROR_RE.test(detail)) {
      return undefined;
    }
    throw new Error(`Unexpected Playwright locator failure reading button state: ${detail}`, {
      cause: locatorError,
    });
  }
}

async function performRageClickOnButton(
  page: Page,
  button: Locator,
  expectedLabel: string,
): Promise<void> {
  const urlBefore = page.url();
  await button.click({ timeout: 2_000, noWaitAfter: true });
  await page.waitForTimeout(50);

  // Re-verify the page has NOT navigated away and the nth() locator STILL refers to the
  // same non-destructive button before issuing the second click.
  if (page.url() === urlBefore) {
    try {
      const currentLabel = await readSafeButtonLabel(button);
      if (currentLabel === expectedLabel) {
        await button.click({ timeout: 1_000, noWaitAfter: true });
      }
    } catch (secondClickError: unknown) {
      const detail =
        secondClickError instanceof Error ? secondClickError.message : String(secondClickError);
      if (!TRANSIENT_LOCATOR_ERROR_RE.test(detail)) {
        throw secondClickError;
      }
    }
  }

  await waitForNetworkIdleBounded(page, 1_500);
  await page.waitForTimeout(200);
}

async function testRouteButtons(
  ctx: CheckContext,
  baseUrl: string,
  targetOrigin: string,
  route: string,
): Promise<ButtonChaosOutcome> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page) => {
    const highIssues: string[] = [];
    const mediumIssues: string[] = [];
    let activeMutationWindow: MutationRecord[] | undefined;
    let activeButtonLabel = '';

    const onPageError = (error: Error): void => {
      if (
        isPageErrorAlreadyReported(
          ctx,
          INTERACTIVE_CHECK_ID,
          route,
          sanitizeSingleLineForTerminal(error.message),
        )
      ) {
        return;
      }
      const label = activeButtonLabel !== '' ? ` after clicking "${activeButtonLabel}"` : '';
      highIssues.push(
        `${safeRoute}: uncaught JS error${label}: ${sanitizeSingleLineForTerminal(error.message)}`,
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
        const label = activeButtonLabel !== '' ? ` after clicking "${activeButtonLabel}"` : '';
        highIssues.push(
          `${safeRoute}: HTTP ${String(res.status())} from ${sanitizeForTerminal(resUrl.pathname)}${label}`,
        );
      }
    };

    const onRequest = (req: Request): void => {
      if (activeMutationWindow === undefined || !MUTATION_METHODS.has(req.method())) {
        return;
      }
      const reqUrl = parseUrlOrUndefined(req.url());
      if (
        reqUrl === undefined ||
        reqUrl.origin !== targetOrigin ||
        isRouteIgnored(reqUrl.pathname, ctx.ignoredRoutes)
      ) {
        return;
      }
      const postData = req.postData() ?? '';
      // Hash request body for deduplication without ever echoing raw form fields/secrets into evidence.
      const bodyDigest = createHash('sha256').update(postData).digest('hex').slice(0, 12);
      const safePathname = sanitizeForTerminal(reqUrl.pathname);
      activeMutationWindow.push({
        dedupeKey: `${req.method()} ${safePathname} #${bodyDigest}`,
        displayLabel: `${req.method()} ${safePathname}`,
      });
    };

    page.on('pageerror', onPageError);
    page.on('response', onResponse);
    page.on('request', onRequest);

    try {
      const targetUrl = resolveSafeProbeUrl(baseUrl, route);
      try {
        await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
      } catch (navError: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw navError;
        }
        const detail = navError instanceof Error ? navError.message : String(navError);
        return {
          clicksAttempted: 0,
          highIssues: [`${safeRoute}: failed to navigate (${sanitizeSingleLineForTerminal(detail)})`],
          mediumIssues: [],
        };
      }

      await waitForNetworkIdleBounded(page, 2_500);

      let clicksAttempted = 0;

      for (let index = 0; clicksAttempted < MAX_BUTTONS_PER_PAGE; index += 1) {
        throwIfAborted(ctx.signal, 'Interactive UI chaos check aborted.');
        const currentButtonCount = await page.locator('button').count();
        if (index >= currentButtonCount) {
          break;
        }

        const candidate = page.locator('button').nth(index);
        const label = await readSafeButtonLabel(candidate);
        if (label === undefined) {
          continue;
        }

        clicksAttempted += 1;
        const safeLabel = sanitizeForTerminal(label);
        activeButtonLabel = safeLabel;
        const windowMutations: MutationRecord[] = [];
        activeMutationWindow = windowMutations;

        try {
          await performRageClickOnButton(page, candidate, label);
        } catch (clickError: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw clickError;
          }
          const detail = clickError instanceof Error ? clickError.message : String(clickError);
          if (!TRANSIENT_LOCATOR_ERROR_RE.test(detail)) {
            highIssues.push(
              `${safeRoute}: error clicking "${safeLabel}": ${sanitizeSingleLineForTerminal(detail)}`,
            );
          }
        } finally {
          activeMutationWindow = undefined;
          activeButtonLabel = '';
        }

        const mutationCounts = new Map<string, { readonly label: string; count: number }>();
        for (const rec of windowMutations) {
          const existing = mutationCounts.get(rec.dedupeKey);
          if (existing !== undefined) {
            existing.count += 1;
          } else {
            mutationCounts.set(rec.dedupeKey, { label: rec.displayLabel, count: 1 });
          }
        }
        for (const entry of mutationCounts.values()) {
          if (entry.count >= 2) {
            mediumIssues.push(
              `${safeRoute}: rapid 2-click rage-click on "${safeLabel}" sent ${String(entry.count)} identical mutations (${entry.label}) without a double-submit guard`,
            );
          }
        }

        const currentUrl = page.url();
        const parsedCurrent = parseUrlOrUndefined(currentUrl);
        const navigatedAway =
          parsedCurrent !== undefined
            ? parsedCurrent.pathname !== targetUrl.pathname
            : currentUrl !== targetUrl.href;
        if (navigatedAway) {
          try {
            await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
            await waitForNetworkIdleBounded(page, 2_000);
          } catch (returnNavError: unknown) {
            if (isSignalAborted(ctx.signal)) {
              throw returnNavError;
            }
            const detail =
              returnNavError instanceof Error ? returnNavError.message : String(returnNavError);
            highIssues.push(
              `${safeRoute}: failed to return to route after clicking "${safeLabel}" (${sanitizeSingleLineForTerminal(detail)})`,
            );
            break;
          }
        }
      }

      return {
        clicksAttempted,
        highIssues,
        mediumIssues,
      };
    } finally {
      page.off('pageerror', onPageError);
      page.off('response', onResponse);
      page.off('request', onRequest);
    }
  });
}

export const interactiveUiChaosCheck: CheckPlugin = {
  id: 'browser/interactive-ui-chaos',
  name: 'Interactive UI & Rage-Click Chaos Check',
  category: 'browser',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/interactive-ui-chaos', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;

    const allHighIssues: string[] = [];
    const allMediumIssues: string[] = [];
    const affectedRoutes = new Set<string>();
    let totalButtonsClicked = 0;

    for (const route of routes) {
      throwIfAborted(ctx.signal, 'Interactive UI chaos check aborted.');
      const outcome = await testRouteButtons(ctx, requirement.localUrl, targetOrigin, route);
      totalButtonsClicked += outcome.clicksAttempted;

      if (outcome.highIssues.length > 0 || outcome.mediumIssues.length > 0) {
        affectedRoutes.add(sanitizeForTerminal(route));
      }
      allHighIssues.push(...outcome.highIssues);
      allMediumIssues.push(...outcome.mediumIssues);
    }

    const combined = [...allHighIssues, ...allMediumIssues];
    if (combined.length === 0) {
      return {
        id: 'browser/interactive-ui-chaos',
        passed: true,
        severity: 'info',
        summary: `Rage-clicked ${String(totalButtonsClicked)} interactive button(s) across ${String(routes.length)} route(s) with zero JS crashes, 5xx failures, or duplicate mutations.`,
        evidence: withAlreadyReportedNote(
          ctx,
          INTERACTIVE_CHECK_ID,
          `Routes exercised: ${routes.map(sanitizeForTerminal).join(', ')}`,
        ),
        durationMs: elapsedMs(startedAt),
      };
    }

    const severity = allHighIssues.length > 0 ? 'high' : 'medium';
    return {
      id: 'browser/interactive-ui-chaos',
      passed: false,
      severity,
      summary: `Found ${String(combined.length)} interactive UI failure(s) across ${String(affectedRoutes.size)} route(s) while clicking ${String(totalButtonsClicked)} button(s).`,
      evidence: withAlreadyReportedNote(ctx, INTERACTIVE_CHECK_ID, combined.slice(0, 20).join('\n')),
      ...(affectedRoutes.size > 0 ? { affectedTarget: Array.from(affectedRoutes).join(', ') } : {}),
      fixHint:
        'Disable submit/action buttons while async mutations are pending to prevent duplicate submissions, handle API failures gracefully in the UI, and eliminate uncaught click-handler errors.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
