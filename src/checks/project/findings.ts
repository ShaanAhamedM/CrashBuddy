import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';
import type { CheckResult, CheckSeverity, FindingLocation } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import { formatCappedEvidence, highestSeverity } from './project-files.js';

/** One problem found in a project file. `message` must never contain a secret value. */
export interface ProjectFinding {
  readonly relPath: string;
  readonly line: number;
  readonly severity: CheckSeverity;
  readonly message: string;
}

const MAX_AFFECTED_TARGETS = 3;
const MAX_LOCATIONS = 10;

/** The first few findings as file and line pairs, for tools that open the file for the user. */
export function toLocations(findings: readonly ProjectFinding[]): FindingLocation[] {
  return findings.slice(0, MAX_LOCATIONS).map((finding) => ({
    file: sanitizeForTerminal(finding.relPath),
    line: finding.line,
  }));
}

export function sortFindings(findings: readonly ProjectFinding[]): ProjectFinding[] {
  return [...findings].sort(
    (a, b) =>
      compareOrdinal(a.relPath, b.relPath) ||
      a.line - b.line ||
      compareOrdinal(a.message, b.message),
  );
}

export interface FailResultOptions {
  readonly id: string;
  readonly startedAt: number;
  readonly summary: string;
  readonly fixHint: string;
  readonly partial: boolean;
  readonly extraNotes?: readonly string[];
}

/** Builds the failing result for a list of findings: severity is the highest among them. */
export function buildFailResult(
  findings: readonly ProjectFinding[],
  options: FailResultOptions,
): CheckResult {
  const sorted = sortFindings(findings);
  const paths = Array.from(new Set(sorted.map((finding) => finding.relPath)));
  const shown = paths.slice(0, MAX_AFFECTED_TARGETS).map((path) => sanitizeForTerminal(path));
  const affectedTarget =
    paths.length > MAX_AFFECTED_TARGETS
      ? `${shown.join(', ')}, +${String(paths.length - MAX_AFFECTED_TARGETS)} more`
      : shown.join(', ');
  return {
    id: options.id,
    passed: false,
    severity: highestSeverity(sorted.map((finding) => finding.severity)),
    summary: sanitizeForTerminal(options.summary),
    evidence: formatCappedEvidence(
      sorted.map((finding) => finding.message),
      options.partial,
      options.extraNotes,
    ),
    affectedTarget,
    locations: toLocations(sorted),
    fixHint: options.fixHint,
    durationMs: elapsedMs(options.startedAt),
  };
}
