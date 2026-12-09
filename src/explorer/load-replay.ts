import type { Page } from 'playwright';
import { throwIfAborted } from '../core/abort.js';
import type { Journey } from '../types/journey.js';
import { runJourney, type JourneyOutcome } from './journey-runner.js';
import { createUniqueToken, type ResolvedAccounts } from './placeholders.js';
import type { WatchedProblem } from './problem-watch.js';

/** Slowest visitors may take this many times as long as a lone visitor before it counts as slow. */
export const SLOWDOWN_FACTOR = 5;
/** ...or this much longer, whichever is larger, so a fast journey is not flagged for a small delay. */
export const SLOWDOWN_MIN_EXTRA_MS = 4_000;
const MAX_DISTINCT_PROBLEMS = 10;

export interface LoadReplayInput {
  readonly journey: Journey;
  readonly baseUrl: string;
  readonly visitors: number;
  readonly accounts: ResolvedAccounts;
  readonly scrub: (text: string) => string;
  readonly ignoredRoutes?: readonly string[];
  readonly stepTimeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Gives one visitor a page in its own fresh browser context, and cleans it up afterwards. */
  readonly openPage: <T>(use: (page: Page) => Promise<T>) => Promise<T>;
}

export interface VisitorFailure {
  /** Which visitor (starting at 1) saw the failure. */
  readonly visitor: number;
  readonly failedStep: number;
  readonly stepLabel: string;
  readonly reason: string;
}

export type LoadReplayReport =
  /** The journey already fails for a lone visitor, so a load test would say nothing new. */
  | { readonly kind: 'fails-alone'; readonly failure: VisitorFailure }
  | {
      readonly kind: 'measured';
      readonly visitors: number;
      readonly aloneMs: number;
      /** How long each successful visitor took, fastest first. */
      readonly durationsMs: readonly number[];
      readonly slowestMs: number;
      readonly failures: readonly VisitorFailure[];
      /** Distinct errors the app reported while visitors used it together. */
      readonly problems: readonly WatchedProblem[];
      readonly slowedDown: boolean;
    };

/** True when the slowest visitor took much longer than a lone visitor did. */
export function isSlowedDown(aloneMs: number, slowestMs: number): boolean {
  return slowestMs >= Math.max(aloneMs * SLOWDOWN_FACTOR, aloneMs + SLOWDOWN_MIN_EXTRA_MS);
}

function toFailure(
  visitor: number,
  outcome: Extract<JourneyOutcome, { ok: false }>,
): VisitorFailure {
  return {
    visitor,
    failedStep: outcome.failedStep,
    stepLabel: outcome.stepLabel,
    reason: outcome.reason,
  };
}

/**
 * Plays `journey` once alone, then with `visitors` visitors at the same moment, each in its own
 * browser context (so each has its own cookies and its own unique values). Shows whether the
 * journey keeps working, and keeps its speed, when several people use the site together. This is
 * a realistic-use test with a few real browsers, not a high-volume traffic test.
 */
export async function replayUnderLoad(input: LoadReplayInput): Promise<LoadReplayReport> {
  const playOne = (): Promise<JourneyOutcome> =>
    input.openPage((page) =>
      runJourney({
        journey: input.journey,
        baseUrl: input.baseUrl,
        page,
        values: { accounts: input.accounts, unique: createUniqueToken() },
        scrub: input.scrub,
        ...(input.ignoredRoutes !== undefined ? { ignoredRoutes: input.ignoredRoutes } : {}),
        ...(input.stepTimeoutMs !== undefined ? { stepTimeoutMs: input.stepTimeoutMs } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      }),
    );

  const alone = await playOne();
  if (!alone.ok) {
    return { kind: 'fails-alone', failure: toFailure(1, alone) };
  }
  throwIfAborted(input.signal, 'Load replay aborted.');

  const outcomes = await Promise.all(Array.from({ length: input.visitors }, playOne));
  const failures: VisitorFailure[] = [];
  const durations: number[] = [];
  const problems = new Map<string, WatchedProblem>();
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.ok) {
      durations.push(outcome.durationMs);
    } else {
      failures.push(toFailure(index + 1, outcome));
    }
    for (const problem of outcome.problems) {
      if (problems.size < MAX_DISTINCT_PROBLEMS) {
        problems.set(`${problem.kind}|${problem.detail}`, problem);
      }
    }
  }
  durations.sort((a, b) => a - b);
  const slowestMs = durations.at(-1) ?? 0;
  return {
    kind: 'measured',
    visitors: input.visitors,
    aloneMs: alone.durationMs,
    durationsMs: durations,
    slowestMs,
    failures,
    problems: Array.from(problems.values()),
    slowedDown: isSlowedDown(alone.durationMs, slowestMs),
  };
}
