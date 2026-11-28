import type { Locator, Page, Request, Response } from 'playwright';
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

const MAX_BUTTONS_PER_PAGE = 5;
const DESTRUCTIVE_BUTTON_RE =
  /\b(?:delete|remove|destroy|drop|purge|wipe|terminate|close\s+account|cancel\s+account|sign\s*out|log\s*out|logout|reset|revoke|unsubscribe)\b/i;
const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

interface ButtonChaosOutcome {
  readonly clicksAttempted: number;
  readonly highIssues: readonly string[];
  readonly mediumIssues: readonly string[];
}

async function readSafeButtonLabel(button: Locator): Promise<string | undefined> {
  try {
    const visible = await button.isVisible();
    if (!visible) {
      return undefined;
    }

    const [enabled, typeAttr, text, ariaLabel] = await Promise.all([
      button.isEnabled({ timeout: 1_000 }),
      button.getAttribute('type', { timeout: 1_000 }),
      button.textContent({ timeout: 1_000 }),
      button.getAttribute('aria-label', { timeout: 1_000 }),
    ]);

    if (!enabled || typeAttr?.toLowerCase() === 'reset') {
      return undefined;
    }

    const combinedLabel = `${text ?? ''} ${ariaLabel ?? ''}`.replace(/\s+/g, ' ').trim();
    if (DESTRUCTIVE_BUTTON_RE.test(combinedLabel)) {
      return undefined;
    }

    return combinedLabel.length > 0 ? combinedLabel : '[unlabeled button]';
  } catch (locatorError: unknown) {
    void locatorError;
    return undefined;
  }
}

async function performRageClickOnButton(page: Page, button: Locator): Promise<void> {
  await button.click({ timeout: 2_000, noWaitAfter: true });
  await page.waitForTimeout(50);

  try {
    const stillVisible = await button.isVisible();
    const stillEnabled = stillVisible ? await button.isEnabled() : false;
    if (stillVisible && stillEnabled) {
      await button.click({ timeout: 1_000, noWaitAfter: true });
    }
  } catch (secondClickError: unknown) {
    const detail = secondClickError instanceof Error ? secondClickError.message : String(secondClickError);
    if (!/timeout|detached|not visible|not enabled|closed/i.test(detail)) {
      throw secondClickError;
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
  return withIsolatedPage(ctx, async (page) => {
    const highIssues: string[] = [];
    const mediumIssues: string[] = [];
    let activeMutationWindow: string[] | undefined;
    let activeButtonLabel = '';

    page.on('pageerror', (error: Error) => {
      const label = activeButtonLabel !== '' ? ` after clicking "${activeButtonLabel}"` : '';
      highIssues.push(`${route}: uncaught JS error${label}: ${sanitizeForTerminal(error.message)}`);
    });

    page.on('response', (res: Response) => {
      try {
        const resUrl = new URL(res.url());
        if (
          resUrl.origin === targetOrigin &&
          res.status() >= 500 &&
          !isRouteIgnored(resUrl.pathname, ctx.ignoredRoutes)
        ) {
          const label = activeButtonLabel !== '' ? ` after clicking "${activeButtonLabel}"` : '';
          highIssues.push(
            `${route}: HTTP ${String(res.status())} from ${sanitizeForTerminal(resUrl.pathname)}${label}`,
          );
        }
      } catch (urlError: unknown) {
        void urlError;
      }
    });

    page.on('request', (req: Request) => {
      if (activeMutationWindow === undefined || !MUTATION_METHODS.has(req.method())) {
        return;
      }
      try {
        const reqUrl = new URL(req.url());
        if (reqUrl.origin !== targetOrigin || isRouteIgnored(reqUrl.pathname, ctx.ignoredRoutes)) {
          return;
        }
        const postData = req.postData() ?? '';
        activeMutationWindow.push(`${req.method()} ${reqUrl.pathname} body=${postData.slice(0, 128)}`);
      } catch (urlError: unknown) {
        void urlError;
      }
    });

    const targetUrl = resolveSafeProbeUrl(baseUrl, route);
    try {
      await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
    } catch (navError: unknown) {
      const detail = navError instanceof Error ? navError.message : String(navError);
      return {
        clicksAttempted: 0,
        highIssues: [`${route}: failed to navigate (${sanitizeForTerminal(detail)})`],
        mediumIssues: [],
      };
    }

    await waitForNetworkIdleBounded(page, 2_500);

    let clicksAttempted = 0;
    const testedSignatureSet = new Set<string>();
    const totalButtons = await page.locator('button').count();

    for (let index = 0; index < totalButtons && clicksAttempted < MAX_BUTTONS_PER_PAGE; index += 1) {
      const candidate = page.locator('button').nth(index);
      const label = await readSafeButtonLabel(candidate);
      if (label === undefined) {
        continue;
      }

      const buttonSig = `${String(index)}:${label}`;
      if (testedSignatureSet.has(buttonSig)) {
        continue;
      }
      testedSignatureSet.add(buttonSig);

      clicksAttempted += 1;
      activeButtonLabel = sanitizeForTerminal(label);
      const windowMutations: string[] = [];
      activeMutationWindow = windowMutations;

      try {
        await performRageClickOnButton(page, candidate);
      } catch (clickError: unknown) {
        const detail = clickError instanceof Error ? clickError.message : String(clickError);
        if (!/timeout|detached|not visible|not enabled|closed/i.test(detail)) {
          highIssues.push(`${route}: error clicking "${activeButtonLabel}": ${sanitizeForTerminal(detail)}`);
        }
      } finally {
        activeMutationWindow = undefined;
      }

      const mutationCounts = new Map<string, number>();
      for (const reqKey of windowMutations) {
        mutationCounts.set(reqKey, (mutationCounts.get(reqKey) ?? 0) + 1);
      }
      for (const [reqKey, hitCount] of mutationCounts) {
        if (hitCount >= 2) {
          mediumIssues.push(
            `${route}: rapid 2-click rage-click on "${activeButtonLabel}" sent ${String(hitCount)} identical mutations (${sanitizeForTerminal(reqKey)}) without a double-submit guard`,
          );
        }
      }

      const currentUrl = page.url();
      let navigatedAway: boolean;
      try {
        navigatedAway = new URL(currentUrl).pathname !== targetUrl.pathname;
      } catch (urlError: unknown) {
        void urlError;
        navigatedAway = currentUrl !== targetUrl.href;
      }
      if (navigatedAway) {
        await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
        await waitForNetworkIdleBounded(page, 2_000);
      }
    }

    return {
      clicksAttempted,
      highIssues,
      mediumIssues,
    };
  });
}

export const interactiveUiChaosCheck: CheckPlugin = {
  id: 'browser/interactive-ui-chaos',
  name: 'Interactive UI & Rage-Click Chaos Check',
  category: 'browser',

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
      const outcome = await testRouteButtons(ctx, requirement.localUrl, targetOrigin, route);
      totalButtonsClicked += outcome.clicksAttempted;

      if (outcome.highIssues.length > 0 || outcome.mediumIssues.length > 0) {
        affectedRoutes.add(route);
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
        evidence: `Routes exercised: ${routes.join(', ')}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const severity = allHighIssues.length > 0 ? 'high' : 'medium';
    return {
      id: 'browser/interactive-ui-chaos',
      passed: false,
      severity,
      summary: `Found ${String(combined.length)} interactive UI failure(s) across ${String(affectedRoutes.size)} route(s) while clicking ${String(totalButtonsClicked)} button(s).`,
      evidence: combined.slice(0, 20).join('\n'),
      ...(affectedRoutes.size > 0 ? { affectedTarget: Array.from(affectedRoutes).join(', ') } : {}),
      fixHint:
        'Disable submit/action buttons while async mutations are pending to prevent duplicate submissions, handle API failures gracefully in the UI, and eliminate uncaught click-handler errors.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
