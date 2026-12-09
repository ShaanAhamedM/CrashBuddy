import {
  isPageErrorAlreadyReported,
  requireBrowserTarget,
  selectPublicPageRoutes,
  withAlreadyReportedNote,
  withIsolatedPage,
  type BrowserSession,
} from '../browser/launcher.js';
import {
  exploreSite,
  type ExplorationReport,
  type ExplorerInput,
  type InteractionProblem,
} from '../../explorer/explorer.js';
import { loadJourneyFile } from '../../explorer/journey-file.js';
import { runJourney } from '../../explorer/journey-runner.js';
import {
  createSecretScrubber,
  createUniqueToken,
  resolveAccounts,
  type ResolvedAccounts,
} from '../../explorer/placeholders.js';
import type { ProblemKind } from '../../explorer/problem-watch.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { JourneyFile } from '../../types/journey.js';
import type { CheckContext, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import {
  formatCappedEvidence,
  makePassResult,
  makeSkippedResult,
} from '../project/project-files.js';

const MAX_SEED_ROUTES = 15;

export type SiteWalk =
  | { readonly ok: true; readonly report: ExplorationReport }
  | { readonly ok: false; readonly skippedResult: CheckResult };

/** One exploration per browser session: the explorer checks share it because walking the site is slow. */
const walksBySession = new WeakMap<BrowserSession, Promise<ExplorationReport>>();

/**
 * When the journeys file names a login journey, returns the step that plays it before the walk so
 * the explorer sees the logged-in site. A broken journeys file is ignored here (the journey
 * checks report it); a login that cannot run becomes a note in the report.
 */
async function createLoginStep(
  ctx: CheckContext,
  baseUrl: string,
): Promise<ExplorerInput['prepare']> {
  let file: JourneyFile | undefined;
  try {
    file = await loadJourneyFile(ctx.targetPath);
  } catch {
    // The journeys file is invalid; explorer/journeys says so. Explore without logging in.
    return undefined;
  }
  const journey = file?.journeys.find((candidate) => candidate.name === file.loginJourney);
  if (file === undefined || journey === undefined) {
    return undefined;
  }

  let accounts: ResolvedAccounts;
  try {
    accounts = resolveAccounts(file.accounts, process.env);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : 'the test account could not be read.';
    return () => Promise.resolve(`Explored without logging in: ${sanitizeForTerminal(reason)}`);
  }
  const scrub = createSecretScrubber(accounts);
  return async (page) => {
    const outcome = await runJourney({
      journey,
      baseUrl,
      page,
      values: { accounts, unique: createUniqueToken() },
      scrub,
      ...(ctx.ignoredRoutes !== undefined ? { ignoredRoutes: ctx.ignoredRoutes } : {}),
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    return outcome.ok
      ? undefined
      : `Explored without logging in: the login journey "${journey.name}" failed at step ${String(outcome.failedStep)} (${outcome.stepLabel}): ${outcome.reason}`;
  };
}

async function startWalk(ctx: CheckContext, baseUrl: string): Promise<ExplorationReport> {
  const prepare = await createLoginStep(ctx, baseUrl);
  return exploreSite({
    baseUrl,
    seedRoutes: selectPublicPageRoutes(ctx, MAX_SEED_ROUTES),
    ...(ctx.ignoredRoutes !== undefined ? { ignoredRoutes: ctx.ignoredRoutes } : {}),
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    ...(prepare !== undefined ? { prepare } : {}),
    openPage: (use) => withIsolatedPage(ctx, use),
  });
}

/**
 * Returns the shared exploration of the running site, starting it on first use. When the site
 * cannot be explored (no server, `--no-browser`, or the first page does not load) it returns the
 * skipped result the calling check should hand back.
 */
export async function getSiteWalk(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): Promise<SiteWalk> {
  const target = requireBrowserTarget(ctx, checkId, startedAt);
  if (!target.ok) {
    return { ok: false, skippedResult: target.skippedResult };
  }
  let walk: Promise<ExplorationReport>;
  if (ctx.browserSession === undefined) {
    walk = startWalk(ctx, target.localUrl);
  } else {
    walk = walksBySession.get(ctx.browserSession) ?? startWalk(ctx, target.localUrl);
    walksBySession.set(ctx.browserSession, walk);
  }
  const report = await walk;
  if (report.pagesVisited.length === 0) {
    return {
      ok: false,
      skippedResult: makeSkippedResult(
        checkId,
        startedAt,
        'no page of the site could be opened to explore.',
      ),
    };
  }
  return { ok: true, report };
}

const PROBLEM_WORDS: Readonly<Record<ProblemKind, string>> = {
  'page-error': 'uncaught error',
  'console-error': 'error in the console',
  'server-error': 'server error',
  'missing-resource': 'missing page or data',
  'request-failed': 'failed request',
};

/** True for problems that mean the app itself broke (a crash or a server error), not just noise. */
export function isBreakage(kind: ProblemKind): boolean {
  return kind === 'page-error' || kind === 'server-error';
}

/** One evidence line per problem, for example `/buggy: clicked "Load more" -> server error: 500 GET /api/fail`. */
export function describeInteractionProblems(entries: readonly InteractionProblem[]): string[] {
  return entries.flatMap((entry) =>
    entry.problems.map(
      (problem) =>
        `${entry.route}: ${entry.action} -> ${PROBLEM_WORDS[problem.kind]}: ${problem.detail}`,
    ),
  );
}

function endedEarlyNote(report: ExplorationReport): string {
  switch (report.endedBecause) {
    case 'page-budget':
      return 'The page limit was reached, so some pages were not visited.';
    case 'time-budget':
      return 'The time limit was reached, so some pages were not visited.';
    case 'finished':
      return '';
  }
}

/** Remarks to add to the evidence: why the walk stopped early and anything else the user should know. */
export function walkNotes(report: ExplorationReport): string {
  return [endedEarlyNote(report), ...report.notes].filter((note) => note !== '').join('\n');
}

/**
 * Removes uncaught page errors that an earlier browser check already reported on the same page, so
 * one bug is not blamed on the user twice. The skipped errors are counted in the note that
 * `withAlreadyReportedNote` adds to the evidence.
 */
function dropAlreadyReported(
  ctx: CheckContext,
  checkId: string,
  entries: readonly InteractionProblem[],
): InteractionProblem[] {
  return entries
    .map((entry) => ({
      ...entry,
      problems: entry.problems.filter(
        (problem) =>
          problem.kind !== 'page-error' ||
          !isPageErrorAlreadyReported(ctx, checkId, entry.route, problem.detail),
      ),
    }))
    .filter((entry) => entry.problems.length > 0);
}

/** The wording and data that make one interaction check differ from another. */
export interface InteractionCheckSpec {
  readonly id: string;
  /** How many interactions the explorer tried (clicks or form submissions). */
  readonly tried: number;
  /** What went wrong in them. */
  readonly entries: readonly InteractionProblem[];
  readonly skipReason: string;
  readonly passSummary: string;
  readonly failSummary: (count: number) => string;
  readonly fixHint: string;
}

/** Turns what the explorer found for clicks or forms into the check result. */
export function interactionCheckResult(
  ctx: CheckContext,
  report: ExplorationReport,
  spec: InteractionCheckSpec,
  startedAt: number,
): CheckResult {
  if (spec.tried === 0) {
    return {
      ...makeSkippedResult(spec.id, startedAt, spec.skipReason),
      evidence: walkNotes(report),
    };
  }
  const entries = dropAlreadyReported(ctx, spec.id, spec.entries);
  const note = walkNotes(report);
  if (entries.length === 0) {
    return makePassResult(
      spec.id,
      startedAt,
      spec.passSummary,
      withAlreadyReportedNote(ctx, spec.id, note),
    );
  }
  const breaks = entries.some((entry) =>
    entry.problems.some((problem) => isBreakage(problem.kind)),
  );
  return {
    id: spec.id,
    passed: false,
    severity: breaks ? 'high' : 'medium',
    summary: spec.failSummary(entries.length),
    evidence: withAlreadyReportedNote(
      ctx,
      spec.id,
      formatCappedEvidence(describeInteractionProblems(entries), false, [note]),
    ),
    affectedTarget: Array.from(new Set(entries.map((entry) => entry.route))).join(', '),
    fixHint: spec.fixHint,
    durationMs: elapsedMs(startedAt),
  };
}
