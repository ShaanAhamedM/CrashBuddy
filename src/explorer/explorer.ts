import type { Page } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../core/abort.js';
import { sanitizeForTerminal } from '../core/terminal-text.js';
import { isRouteIgnored } from '../checks/route-filter.js';
import { probeHttp, resolveSafeProbeUrl } from '../checks/http-probe.js';
import { waitForNetworkIdleBounded } from '../checks/browser/launcher.js';
import { toSafePath } from '../harness/crawl.js';
import { clickButton, describeForm, submitForm } from './interactions.js';
import { capturePageSnapshot, type PageSnapshot } from './page-snapshot.js';
import { watchProblems, type WatchedProblem } from './problem-watch.js';
import { installRequestGuard } from './request-guard.js';

/** How much of the site the explorer may use. One object so the run modes can change it later. */
export interface ExploreBudget {
  readonly maxPages: number;
  readonly maxClicksPerPage: number;
  readonly maxFormsPerPage: number;
  /** Links that were not visited are checked with a plain request, up to this many. */
  readonly maxLinkChecks: number;
  readonly pageTimeoutMs: number;
  readonly maxTotalMs: number;
}

export const DEFAULT_EXPLORE_BUDGET: ExploreBudget = {
  maxPages: 12,
  maxClicksPerPage: 4,
  maxFormsPerPage: 2,
  maxLinkChecks: 40,
  pageTimeoutMs: 10_000,
  maxTotalMs: 45_000,
};

export interface ExplorerInput {
  readonly baseUrl: string;
  /** Pages to start from. `/` is always added. */
  readonly seedRoutes: readonly string[];
  readonly ignoredRoutes?: readonly string[];
  readonly budget?: ExploreBudget;
  readonly signal?: AbortSignal;
  /**
   * Runs once on the explorer's page before the walk, for example to log in. It returns a note
   * for the report when something went wrong, which does not stop the walk.
   */
  readonly prepare?: (page: Page) => Promise<string | undefined>;
  /** Gives the explorer one browser page to work in, and cleans it up afterwards. */
  readonly openPage: <T>(use: (page: Page) => Promise<T>) => Promise<T>;
}

export interface BrokenLink {
  /** Page the link was found on, or "(start)" for a page the explorer began with. */
  readonly from: string;
  readonly to: string;
  /** HTTP status, or 0 when the page did not load at all. */
  readonly status: number;
}

export interface InteractionProblem {
  readonly route: string;
  /** What the explorer did, for example `clicked "Load more"` or `submitted form to /contact`. */
  readonly action: string;
  readonly problems: readonly WatchedProblem[];
}

export interface SkippedInteraction {
  readonly route: string;
  readonly action: string;
  readonly reason: string;
}

export interface ExplorationReport {
  readonly pagesVisited: readonly string[];
  readonly brokenLinks: readonly BrokenLink[];
  readonly clickProblems: readonly InteractionProblem[];
  readonly formProblems: readonly InteractionProblem[];
  readonly clicksTried: number;
  readonly formsTried: number;
  readonly skipped: readonly SkippedInteraction[];
  /** Plain-language remarks for the user, such as a login that did not work. */
  readonly notes: readonly string[];
  /** Why the walk ended: everything reachable was seen, or a page or time budget ran out. */
  readonly endedBecause: 'finished' | 'page-budget' | 'time-budget';
}

interface LoadedPage {
  readonly status: number;
  readonly snapshot: PageSnapshot;
}

const SNAPSHOT_LIMITS = { maxLinks: 200, maxButtons: 30, maxForms: 10, maxFieldsPerForm: 25 };
const START_LABEL = '(start)';

function isHealthyStatus(status: number): boolean {
  return status > 0 && status < 400;
}

function isBrokenStatus(status: number): boolean {
  return status === 0 || status === 404 || status === 410 || status >= 500;
}

/**
 * Walks the running site like a visitor: loads pages, follows links, clicks safe buttons and
 * submits forms with fake data, and records links that lead nowhere and interactions that cause
 * errors. Never leaves the app's own address and never touches risky controls (see
 * `request-guard.ts` and `risky-actions.ts`).
 */
export async function exploreSite(input: ExplorerInput): Promise<ExplorationReport> {
  const budget = input.budget ?? DEFAULT_EXPLORE_BUDGET;
  const base = new URL(resolveSafeProbeUrl(input.baseUrl, '/').origin);
  const startedAt = performance.now();
  const timeIsUp = (): boolean => performance.now() - startedAt > budget.maxTotalMs;

  const queue: string[] = [];
  const queued = new Set<string>();
  const visited: string[] = [];
  const cameFrom = new Map<string, string>();
  const statusOf = new Map<string, number>();
  const linked = new Set<string>();
  const brokenLinks: BrokenLink[] = [];
  const clickProblems: InteractionProblem[] = [];
  const formProblems: InteractionProblem[] = [];
  const skipped: SkippedInteraction[] = [];
  const notes: string[] = [];
  let clicksTried = 0;
  let formsTried = 0;
  let endedBecause: ExplorationReport['endedBecause'] = 'finished';

  const enqueue = (route: string, from: string): void => {
    if (queued.has(route) || isRouteIgnored(route, input.ignoredRoutes)) {
      return;
    }
    queued.add(route);
    queue.push(route);
    cameFrom.set(route, from);
  };
  const routeOf = (rawUrl: string): string | undefined => toSafePath(rawUrl, base);

  for (const seed of ['/', ...input.seedRoutes]) {
    const route = routeOf(seed);
    if (route !== undefined) {
      enqueue(route, START_LABEL);
    }
  }

  async function load(page: Page, route: string): Promise<LoadedPage> {
    const target = resolveSafeProbeUrl(input.baseUrl, route);
    let response: Awaited<ReturnType<Page['goto']>>;
    try {
      response = await page.goto(target.href, {
        waitUntil: 'domcontentloaded',
        timeout: budget.pageTimeoutMs,
      });
    } catch (error: unknown) {
      if (isSignalAborted(input.signal)) {
        throw error;
      }
      return { status: 0, snapshot: { links: [], buttons: [], forms: [] } };
    }
    const status = response?.status() ?? 0;
    if (!isHealthyStatus(status)) {
      return { status, snapshot: { links: [], buttons: [], forms: [] } };
    }
    await waitForNetworkIdleBounded(page, 2_000);
    return { status, snapshot: await capturePageSnapshot(page, SNAPSHOT_LIMITS) };
  }

  /** Runs one interaction on a freshly loaded copy of `route` and reports what went wrong. */
  async function interact(
    page: Page,
    route: string,
    action: string,
    run: (snapshot: PageSnapshot) => Promise<'done' | { readonly skip: string }>,
  ): Promise<readonly WatchedProblem[] | undefined> {
    const fresh = await load(page, route);
    if (!isHealthyStatus(fresh.status)) {
      skipped.push({ route, action, reason: 'the page did not load again' });
      return undefined;
    }
    const watch = watchProblems(page, base.origin, input.ignoredRoutes);
    let outcome: Awaited<ReturnType<typeof run>>;
    try {
      outcome = await run(fresh.snapshot);
    } catch (error: unknown) {
      watch.stop();
      if (isSignalAborted(input.signal)) {
        throw error;
      }
      const detail =
        error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error';
      skipped.push({
        route,
        action,
        reason: `it stopped unexpectedly (${sanitizeForTerminal(detail)})`,
      });
      return undefined;
    }
    const problems = watch.stop();
    if (outcome !== 'done') {
      skipped.push({ route, action, reason: outcome.skip });
      return undefined;
    }
    const landed = routeOf(page.url());
    if (landed !== undefined && landed !== route) {
      enqueue(landed, route);
    }
    return problems;
  }

  async function exploreInteractions(
    page: Page,
    route: string,
    snapshot: PageSnapshot,
  ): Promise<void> {
    for (const button of snapshot.buttons.slice(0, budget.maxClicksPerPage)) {
      if (timeIsUp()) {
        return;
      }
      throwIfAborted(input.signal, 'Site exploration aborted.');
      const action = `clicked "${sanitizeForTerminal(button.label || button.id)}"`;
      const problems = await interact(page, route, action, async (fresh) => {
        const target = fresh.buttons.find((candidate) => candidate.id === button.id);
        if (target === undefined) {
          return { skip: 'the button was gone after reloading the page' };
        }
        const outcome = await clickButton(page, target);
        return outcome.kind === 'clicked' ? 'done' : { skip: outcome.reason };
      });
      if (problems !== undefined) {
        clicksTried += 1;
        if (problems.length > 0) {
          clickProblems.push({ route, action, problems });
        }
      }
    }
    for (const form of snapshot.forms.slice(0, budget.maxFormsPerPage)) {
      if (timeIsUp()) {
        return;
      }
      throwIfAborted(input.signal, 'Site exploration aborted.');
      const action = `submitted ${describeForm(form)}`;
      const problems = await interact(page, route, action, async (fresh) => {
        const target = fresh.forms.find((candidate) => candidate.id === form.id);
        if (target === undefined) {
          return { skip: 'the form was gone after reloading the page' };
        }
        const outcome = await submitForm(page, target, formsTried + 1);
        return outcome.kind === 'submitted' ? 'done' : { skip: outcome.reason };
      });
      if (problems !== undefined) {
        formsTried += 1;
        if (problems.length > 0) {
          formProblems.push({ route, action, problems });
        }
      }
    }
  }

  async function checkUnvisitedLinks(): Promise<void> {
    const toCheck = Array.from(linked)
      .filter((route) => !statusOf.has(route))
      .slice(0, budget.maxLinkChecks);
    for (const route of toCheck) {
      if (timeIsUp()) {
        endedBecause = 'time-budget';
        return;
      }
      throwIfAborted(input.signal, 'Site exploration aborted.');
      try {
        const response = await probeHttp({
          baseUrl: input.baseUrl,
          path: route,
          method: 'GET',
          maxBodyBytes: 1024,
          ...(input.signal !== undefined ? { signal: input.signal } : {}),
        });
        statusOf.set(route, response.status);
      } catch (error: unknown) {
        if (isSignalAborted(input.signal)) {
          throw error;
        }
        // A request that fails outright says more about the server than about this link, so the
        // link is left unjudged instead of being reported as broken.
      }
    }
  }

  await input.openPage(async (page) => {
    await installRequestGuard(page, base.origin);
    const preparationNote = await input.prepare?.(page);
    if (preparationNote !== undefined) {
      notes.push(preparationNote);
    }

    while (queue.length > 0 && visited.length < budget.maxPages) {
      if (timeIsUp()) {
        endedBecause = 'time-budget';
        break;
      }
      throwIfAborted(input.signal, 'Site exploration aborted.');
      const route = queue.shift();
      if (route === undefined) {
        break;
      }
      const loaded = await load(page, route);
      statusOf.set(route, loaded.status);
      if (!isHealthyStatus(loaded.status)) {
        continue;
      }
      visited.push(route);
      for (const link of loaded.snapshot.links) {
        const linkRoute = routeOf(link);
        if (linkRoute !== undefined && !isRouteIgnored(linkRoute, input.ignoredRoutes)) {
          linked.add(linkRoute);
          cameFrom.set(linkRoute, cameFrom.get(linkRoute) ?? route);
          enqueue(linkRoute, route);
        }
      }
      await exploreInteractions(page, route, loaded.snapshot);
    }
  });

  if (endedBecause === 'finished' && queue.length > 0) {
    endedBecause = 'page-budget';
  }

  await checkUnvisitedLinks();

  for (const [route, status] of statusOf) {
    if (isBrokenStatus(status)) {
      brokenLinks.push({ from: cameFrom.get(route) ?? START_LABEL, to: route, status });
    }
  }

  return {
    pagesVisited: visited,
    brokenLinks,
    clickProblems,
    formProblems,
    clicksTried,
    formsTried,
    skipped,
    notes,
    endedBecause,
  };
}
