import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import { sanitizeForTerminal } from './terminal-text.js';

const SEVERITY_ORDER: readonly CheckSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

/** Returns true when any check failed with critical or high severity (CI/CD launch gate). */
export function shouldFailCiGate(results: readonly CheckResult[]): boolean {
  return results.some(
    (result) =>
      !result.passed && (result.severity === 'critical' || result.severity === 'high'),
  );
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

function formatFailedEntry(result: CheckResult): readonly string[] {
  const lines = [
    `  [FAIL] [${result.severity.toUpperCase()}] ${sanitizeForTerminal(result.id)} — ${sanitizeForTerminal(result.summary)} (${result.durationMs}ms)`,
  ];
  if (result.affectedTarget !== undefined) {
    lines.push(`    Target:   ${sanitizeForTerminal(result.affectedTarget)}`);
  }
  lines.push(`    Proof:    ${sanitizeForTerminal(result.evidence)}`);
  if (result.fixHint !== undefined) {
    lines.push(`    Fix Hint: ${sanitizeForTerminal(result.fixHint)}`);
  }
  return lines;
}

function formatSummaryLine(tag: 'PASS' | 'SKIP', result: CheckResult): string {
  return `  [${tag}] [${result.severity.toUpperCase()}] ${sanitizeForTerminal(result.id)} — ${sanitizeForTerminal(result.summary)} (${result.durationMs}ms)`;
}

/** Formats grouped PASS/FAIL/SKIP check results and a final CI scorecard for terminal output. */
export function formatAuditReport(results: readonly CheckResult[]): string {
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

  const gateStatus = shouldFailCiGate(results)
    ? 'FAIL (critical/high checks failed)'
    : 'PASS';

  const scorecard = [
    'Scorecard:',
    `  Passed:      ${passed.length}`,
    `  Failed:      ${failed.length} (severities: ${formatSeverityBreakdown(failed)})`,
    `  Skipped:     ${skipped.length}`,
    `  Launch Gate: ${gateStatus}`,
  ].join('\n');

  sections.push(scorecard);
  return sections.join('\n\n');
}
