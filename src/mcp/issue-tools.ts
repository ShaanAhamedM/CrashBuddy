import { scrubCheckResult } from '../core/audit-runner.js';
import { summarizeIssue, type Issue, type IssueSummary } from '../core/issues.js';
import { SCORE_AREAS, type ScoreAreaId } from '../core/score-summary.js';
import type { LaunchVerdictTier } from '../core/survival-score.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import type { IssueSnapshot } from './issue-store.js';

export const ISSUE_SEVERITIES = ['critical', 'high', 'medium', 'low'] as const;
export const ISSUE_AREAS: readonly ScoreAreaId[] = SCORE_AREAS.map((area) => area.id);
export const DEFAULT_ISSUE_LIMIT = 25;
export const MAX_ISSUE_LIMIT = 100;

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

export interface IssueFilter {
  /** Show this severity and anything worse. */
  readonly minSeverity?: (typeof ISSUE_SEVERITIES)[number];
  readonly area?: ScoreAreaId;
  readonly limit?: number;
}

export interface IssueListPayload {
  readonly targetPath: string;
  readonly score: number;
  readonly verdict: LaunchVerdictTier;
  readonly checksRun: number;
  /** All open issues, before the filter. */
  readonly totalIssues: number;
  /** Issues that match the filter, before the limit. */
  readonly matching: number;
  readonly issues: readonly IssueSummary[];
}

export function listIssuesPayload(snapshot: IssueSnapshot, filter: IssueFilter): IssueListPayload {
  const limit = Math.min(Math.max(filter.limit ?? DEFAULT_ISSUE_LIMIT, 1), MAX_ISSUE_LIMIT);
  const matching = snapshot.issues.filter(
    (issue) =>
      (filter.minSeverity === undefined ||
        SEVERITY_RANK[issue.severity] <= SEVERITY_RANK[filter.minSeverity]) &&
      (filter.area === undefined || issue.area === filter.area),
  );
  return {
    targetPath: snapshot.targetPath,
    score: snapshot.score,
    verdict: snapshot.verdict,
    checksRun: snapshot.checksRun,
    totalIssues: snapshot.issues.length,
    matching: matching.length,
    issues: matching.slice(0, limit).map(summarizeIssue),
  };
}

export function findIssue(snapshot: IssueSnapshot, issueId: string): Issue | undefined {
  return snapshot.issues.find((issue) => issue.id === issueId);
}

/** What happened when one check was run again to confirm a fix. */
export type FixStatus = 'fixed' | 'still-failing' | 'not-run';

export interface FixVerificationPayload {
  readonly issueId: string;
  readonly status: FixStatus;
  readonly message: string;
  readonly scoreBefore: number;
  readonly scoreAfter: number;
  readonly verdict: LaunchVerdictTier;
  readonly remainingIssues: number;
  /** The issue as it stands now, present only when the check still fails. */
  readonly issue?: Issue;
  /** The most important issue left, so the assistant knows what to fix next. */
  readonly nextIssue?: IssueSummary;
}

function describeNotRun(ran: CheckResult | undefined): string {
  if (ran === undefined) {
    return 'The check did not run, so nothing is known about the fix.';
  }
  return `The check was skipped, so nothing is known about the fix: ${ran.summary}`;
}

export function verifyFixPayload(options: {
  readonly issueId: string;
  readonly before: IssueSnapshot;
  readonly after: IssueSnapshot;
  /** The check's result from the run that just finished, if there is one. */
  readonly ran: CheckResult | undefined;
}): FixVerificationPayload {
  const { issueId, before, after } = options;
  const ran =
    options.ran !== undefined ? scrubCheckResult(options.ran, after.settings.auth) : undefined;
  const remaining = after.issues.filter((issue) => issue.id !== issueId);
  const nextIssue = remaining[0];
  const common = {
    issueId,
    scoreBefore: before.score,
    scoreAfter: after.score,
    verdict: after.verdict,
    remainingIssues: after.issues.length,
    ...(nextIssue !== undefined ? { nextIssue: summarizeIssue(nextIssue) } : {}),
  };

  if (ran === undefined || ran.skipped === true) {
    return { ...common, status: 'not-run', message: describeNotRun(ran) };
  }
  if (ran.passed) {
    return {
      ...common,
      status: 'fixed',
      message: `Fixed. The check ${issueId} now passes.`,
    };
  }
  const issue = findIssue(after, issueId);
  return {
    ...common,
    status: 'still-failing',
    message: `Not fixed yet. The check ${issueId} still fails.`,
    ...(issue !== undefined ? { issue } : {}),
  };
}
