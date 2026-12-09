import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';

export type LaunchVerdictTier = 'SHIP READY' | 'RISKY' | 'DO NOT SHIP';

export interface LaunchSurvivalVerdict {
  readonly survivalScore: number;
  readonly verdict: LaunchVerdictTier;
  readonly topKillers: readonly CheckResult[];
}

const SEVERITY_DEDUCTION: Readonly<Record<CheckSeverity, number>> = {
  critical: 45,
  high: 15,
  medium: 6,
  low: 2,
  info: 0,
};

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/**
 * Deterministic 0-100 score: 100 minus a fixed deduction per failed check (critical 45, high 15,
 * medium 6, low 2). Skipped checks are never counted.
 */
export function computeScoreFromResults(results: readonly CheckResult[]): number {
  let totalDeduction = 0;
  for (const result of results) {
    if (!result.passed && result.skipped !== true) {
      totalDeduction += SEVERITY_DEDUCTION[result.severity];
    }
  }
  return Math.max(0, Math.min(100, 100 - totalDeduction));
}

/** Maps a 0-100 score to its verdict tier (90+ SHIP READY, 60-89 RISKY, below 60 DO NOT SHIP). */
export function verdictForScore(score: number): LaunchVerdictTier {
  if (score >= 90) {
    return 'SHIP READY';
  }
  return score >= 60 ? 'RISKY' : 'DO NOT SHIP';
}

/**
 * Computes a deterministic 0-100 Launch Survival Score and verdict tier (`SHIP READY`, `RISKY`,
 * or `DO NOT SHIP`) from executed check results, along with the highest-impact failing checks.
 */
export function computeLaunchSurvivalVerdict(
  results: readonly CheckResult[],
  maxKillers: number = 5,
): LaunchSurvivalVerdict {
  const activeFailures = results.filter((result) => !result.passed && result.skipped !== true);
  const survivalScore = computeScoreFromResults(results);
  const verdict = verdictForScore(survivalScore);

  const topKillers = [...activeFailures]
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compareOrdinal(a.id, b.id),
    )
    .slice(0, Math.max(0, maxKillers));

  return {
    survivalScore,
    verdict,
    topKillers,
  };
}
