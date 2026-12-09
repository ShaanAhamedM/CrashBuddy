import type { CheckSeverity } from '../../types/check.js';
import { STRONG_STACK_TRACE_MARKER_RE } from '../stack-trace.js';

/** What a visitor got back from one page while something underneath was broken. */
export type PageAnswer =
  | {
      readonly kind: 'answered';
      readonly status: number;
      readonly durationMs: number;
      /** True when the page showed the visitor an error trace (file paths, stack frames). */
      readonly leakedTrace: boolean;
    }
  /** The page never answered within the time CrashBuddy was willing to wait. */
  | { readonly kind: 'no-answer'; readonly waitedMs: number }
  /** The connection was closed or refused without an answer. */
  | { readonly kind: 'dropped' };

export type FaultVerdict = 'fine' | 'dropped' | 'hung' | 'leaked-trace' | 'waited-too-long';

/** Error traces from stacks other than Node, which the shared pattern does not cover. */
const OTHER_STACK_TRACE_RE =
  /Traceback \(most recent call last\)|\bat [\w$.]+\([\w$]+\.java:\d+\)|Stack trace:\s*#0|\.rb:\d+:in [`']|System\.\w+Exception:|goroutine \d+ \[/;

/** True when response text shows internals that a visitor should never see. */
export function looksLikeErrorTrace(text: string): boolean {
  return STRONG_STACK_TRACE_MARKER_RE.test(text) || OTHER_STACK_TRACE_RE.test(text);
}

export interface JudgeOptions {
  /** True for the slow fault of a fake service, where taking the whole delay is itself a finding. */
  readonly judgeWaiting: boolean;
  /** A page that took at least this long to answer waited for the slow service all that time. */
  readonly slowWaitThresholdMs: number;
}

/**
 * Decides whether one page coped with the fault. Only the failures that hurt count: a plain error
 * page (500, 503) with no trace is a fine answer, because many apps cannot do better when their
 * database is gone and a calm error message is the right thing to show.
 */
export function judgeAnswer(answer: PageAnswer, options: JudgeOptions): FaultVerdict {
  if (answer.kind === 'no-answer') {
    return 'hung';
  }
  if (answer.kind === 'dropped') {
    return 'dropped';
  }
  if (answer.leakedTrace) {
    return 'leaked-trace';
  }
  if (options.judgeWaiting && answer.durationMs >= options.slowWaitThresholdMs) {
    return 'waited-too-long';
  }
  return 'fine';
}

export const VERDICT_SEVERITY: Readonly<Record<FaultVerdict, CheckSeverity>> = {
  fine: 'info',
  dropped: 'high',
  hung: 'high',
  'leaked-trace': 'medium',
  'waited-too-long': 'medium',
};

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

/** The most serious of several severities. `info` when the list is empty. */
export function worstSeverity(severities: readonly CheckSeverity[]): CheckSeverity {
  let worst: CheckSeverity = 'info';
  for (const severity of severities) {
    if (SEVERITY_RANK[severity] > SEVERITY_RANK[worst]) {
      worst = severity;
    }
  }
  return worst;
}

function seconds(ms: number): string {
  return `${String(Math.round(ms / 100) / 10)} s`;
}

/** One short line for the evidence: what the page did. */
export function describeAnswer(answer: PageAnswer): string {
  if (answer.kind === 'no-answer') {
    return `no answer after ${seconds(answer.waitedMs)}`;
  }
  if (answer.kind === 'dropped') {
    return 'connection closed without an answer';
  }
  const trace = answer.leakedTrace ? ', showed an error trace' : '';
  return `answered ${String(answer.status)} in ${seconds(answer.durationMs)}${trace}`;
}

/** What to tell the user to do, by what went wrong. */
export const VERDICT_FIX_HINTS: Readonly<Record<Exclude<FaultVerdict, 'fine'>, string>> = {
  dropped:
    'Catch the failure where your code calls the service and answer the visitor with a calm error. An unhandled error here can take the whole app down.',
  hung: 'Give every call to an outside service a timeout of a few seconds, so a silent service cannot keep your visitors waiting forever.',
  'leaked-trace':
    'Catch the failure and show a short, friendly message. Keep error details in your logs, not on the page.',
  'waited-too-long':
    'Set a timeout of a few seconds on calls to this service, then show a calm message or a fallback when it runs out.',
};
