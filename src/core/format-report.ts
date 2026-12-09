import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import { computeLaunchSurvivalVerdict } from './survival-score.js';
import {
  sanitizeLinesForTerminal,
  sanitizeSingleLineForTerminal,
} from './terminal-text.js';

export interface FormatAuditReportOptions {
  readonly cageTelemetry?: CageTelemetrySummary;
}

const SEVERITY_ORDER: readonly CheckSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function hasCriticalOrHighFailure(results: readonly CheckResult[]): boolean {
  return results.some(
    (result) =>
      !result.passed && (result.severity === 'critical' || result.severity === 'high'),
  );
}

/**
 * Returns true when the CI/CD launch gate must fail: any check failed with critical or high
 * severity, or the Launch Survival Score verdict is `DO NOT SHIP` (so many smaller failures can
 * no longer pass the gate while the report says "do not ship").
 */
export function shouldFailCiGate(results: readonly CheckResult[]): boolean {
  return (
    hasCriticalOrHighFailure(results) ||
    computeLaunchSurvivalVerdict(results).verdict === 'DO NOT SHIP'
  );
}

function describeLaunchGate(results: readonly CheckResult[]): string {
  if (hasCriticalOrHighFailure(results)) {
    return 'FAIL (critical/high checks failed)';
  }
  if (shouldFailCiGate(results)) {
    return 'FAIL (Survival Score is below 60)';
  }
  return 'PASS';
}

function formatSeverityBreakdown(failed: readonly CheckResult[]): string {
  const counts: Record<CheckSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };

  for (const result of failed) {
    counts[result.severity] += 1;
  }

  const nonZero = SEVERITY_ORDER.filter((sev) => counts[sev] > 0).map(
    (sev) => `${sev}=${counts[sev]}`,
  );
  return nonZero.length === 0 ? 'none' : nonZero.join(', ');
}

function formatIndentedMultiline(prefix: string, rawValue: string): readonly string[] {
  const sanitizedLines = sanitizeLinesForTerminal(rawValue);
  const nonEmpty = sanitizedLines.filter((line) => line.trim() !== '');
  if (nonEmpty.length === 0) {
    return [`${prefix}${sanitizedLines[0] ?? ''}`];
  }
  const continuationIndent = ' '.repeat(prefix.length);
  return nonEmpty.map((line, index) =>
    index === 0 ? `${prefix}${line}` : `${continuationIndent}${line}`,
  );
}

function formatFailedEntry(result: CheckResult): readonly string[] {
  const lines = [
    `  [FAIL] [${result.severity.toUpperCase()}] ${sanitizeSingleLineForTerminal(result.id)} — ${sanitizeSingleLineForTerminal(result.summary)} (${result.durationMs}ms)`,
  ];
  if (result.affectedTarget !== undefined) {
    lines.push(`    Target:   ${sanitizeSingleLineForTerminal(result.affectedTarget)}`);
  }
  lines.push(...formatIndentedMultiline('    Proof:    ', result.evidence));
  if (result.fixHint !== undefined) {
    lines.push(...formatIndentedMultiline('    Fix Hint: ', result.fixHint));
  }
  return lines;
}

function formatSummaryLine(tag: 'PASS' | 'SKIP', result: CheckResult): string {
  return `  [${tag}] [${result.severity.toUpperCase()}] ${sanitizeSingleLineForTerminal(result.id)} — ${sanitizeSingleLineForTerminal(result.summary)} (${result.durationMs}ms)`;
}

/** Formats grouped PASS/FAIL/SKIP check results, CI scorecard, and Launch-Day Verdict banner. */
export function formatAuditReport(
  results: readonly CheckResult[],
  options?: FormatAuditReportOptions,
): string {
  const failed = results
    .filter((result) => !result.passed)
    .sort(
      (a, b) =>
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compareOrdinal(a.id, b.id),
    );
  const skipped = results.filter((result) => result.passed && result.skipped === true);
  const passed = results.filter((result) => result.passed && result.skipped !== true);

  const sections: string[] = [];

  if (failed.length > 0) {
    const lines = [`FAIL (${failed.length}):`];
    for (const result of failed) {
      lines.push(...formatFailedEntry(result));
    }
    sections.push(lines.join('\n'));
  }

  if (skipped.length > 0) {
    const lines = [`SKIP (${skipped.length}):`, ...skipped.map((r) => formatSummaryLine('SKIP', r))];
    sections.push(lines.join('\n'));
  }

  if (passed.length > 0) {
    const lines = [`PASS (${passed.length}):`, ...passed.map((r) => formatSummaryLine('PASS', r))];
    sections.push(lines.join('\n'));
  }

  const gateStatus = describeLaunchGate(results);

  const scorecard = [
    'Scorecard:',
    `  Passed:      ${passed.length}`,
    `  Failed:      ${failed.length} (severities: ${formatSeverityBreakdown(failed)})`,
    `  Skipped:     ${skipped.length}`,
    `  Launch Gate: ${gateStatus}`,
  ].join('\n');

  sections.push(scorecard);

  const survival = computeLaunchSurvivalVerdict(results);
  const verdictLines = [
    'CRASHBUDDY LAUNCH-DAY VERDICT:',
    `  Survival Score: ${survival.survivalScore}/100  [${survival.verdict}]`,
  ];

  const telemetry = options?.cageTelemetry;
  if (telemetry !== undefined && telemetry.sampleCount > 0) {
    verdictLines.push(
      `  Cage Telemetry: Peak Heap ${telemetry.peakHeapMb.toFixed(1)} MB / ${telemetry.memoryLimitMb} MB | Max Event-Loop p99 Lag ${telemetry.maxEventLoopP99Ms.toFixed(1)} ms`,
    );
  }

  if (survival.topKillers.length > 0) {
    verdictLines.push('  What kills you first in production:');
    for (const killer of survival.topKillers) {
      const targetTag =
        killer.affectedTarget !== undefined
          ? ` (${sanitizeSingleLineForTerminal(killer.affectedTarget)})`
          : '';
      verdictLines.push(
        `    - [${killer.severity.toUpperCase()}] ${sanitizeSingleLineForTerminal(killer.id)}${targetTag}: ${sanitizeSingleLineForTerminal(killer.summary)}`,
      );
    }
  } else {
    verdictLines.push('  What kills you first in production: None — all executed checks passed.');
  }

  sections.push(verdictLines.join('\n'));
  return sections.join('\n\n');
}
