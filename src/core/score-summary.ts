import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import {
  computeScoreFromResults,
  verdictForScore,
  type LaunchVerdictTier,
} from './survival-score.js';

export type ScoreAreaId = 'security' | 'reliability' | 'performance' | 'quality';

export interface ScoreAreaDefinition {
  readonly id: ScoreAreaId;
  readonly label: string;
}

/** The four areas shown on the score card, in display order. */
export const SCORE_AREAS: readonly ScoreAreaDefinition[] = [
  { id: 'security', label: 'Security' },
  { id: 'reliability', label: 'Reliability' },
  { id: 'performance', label: 'Performance' },
  { id: 'quality', label: 'Quality' },
];

/** Check ids start with their category ("auth/open-admin-routes"); the category decides the area. */
const AREA_BY_CATEGORY: Readonly<Record<string, ScoreAreaId>> = {
  auth: 'security',
  config: 'security',
  chaos: 'reliability',
  concurrency: 'reliability',
  cage: 'performance',
  speed: 'performance',
  browser: 'quality',
  explorer: 'quality',
  underneath: 'reliability',
  reliability: 'reliability',
  quality: 'quality',
};

const FALLBACK_AREA: ScoreAreaId = 'reliability';

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/** Returns the score area for a check id. Unknown categories (custom plugins) count as reliability. */
export function getScoreAreaForCheckId(checkId: string): ScoreAreaId {
  const category = checkId.split('/')[0] ?? '';
  return AREA_BY_CATEGORY[category] ?? FALLBACK_AREA;
}

export interface AreaScore {
  readonly id: ScoreAreaId;
  readonly label: string;
  /** 0-100, or null when no check in this area actually ran (all skipped or none registered). */
  readonly score: number | null;
  /** Checks that really ran (not skipped). */
  readonly ran: number;
  readonly skipped: number;
  readonly failed: number;
}

export interface SkippedCheckInfo {
  readonly id: string;
  /** The check's own summary, which explains why it was skipped. */
  readonly reason: string;
}

export interface CoverageSummary {
  readonly total: number;
  readonly ran: number;
  readonly skipped: number;
  readonly skippedChecks: readonly SkippedCheckInfo[];
}

export interface ScoreSummary {
  /** Overall 0-100 score, the same number as the Launch Survival Score. */
  readonly overall: number;
  readonly verdict: LaunchVerdictTier;
  readonly areas: readonly AreaScore[];
  readonly coverage: CoverageSummary;
  /** Every real failure, worst first (severity, then id). Skipped checks are never findings. */
  readonly findings: readonly CheckResult[];
}

function isSkipped(result: CheckResult): boolean {
  return result.passed && result.skipped === true;
}

/**
 * Builds the overall score, the four area scores, the coverage line and the sorted findings from
 * executed check results. Pure and deterministic.
 */
export function buildScoreSummary(results: readonly CheckResult[]): ScoreSummary {
  const overall = computeScoreFromResults(results);

  const areas: AreaScore[] = SCORE_AREAS.map((area) => {
    const inArea = results.filter((result) => getScoreAreaForCheckId(result.id) === area.id);
    const skipped = inArea.filter(isSkipped).length;
    const ran = inArea.length - skipped;
    const failed = inArea.filter((result) => !result.passed && !isSkipped(result)).length;
    return {
      id: area.id,
      label: area.label,
      score: ran === 0 ? null : computeScoreFromResults(inArea),
      ran,
      skipped,
      failed,
    };
  });

  const skippedChecks: SkippedCheckInfo[] = results
    .filter(isSkipped)
    .map((result) => ({ id: result.id, reason: result.summary }));

  const findings = results
    .filter((result) => !result.passed && !isSkipped(result))
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compareOrdinal(a.id, b.id),
    );

  return {
    overall,
    verdict: verdictForScore(overall),
    areas,
    coverage: {
      total: results.length,
      ran: results.length - skippedChecks.length,
      skipped: skippedChecks.length,
      skippedChecks,
    },
    findings,
  };
}
