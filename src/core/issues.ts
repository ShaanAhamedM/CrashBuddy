import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CheckResult, CheckSeverity, FindingLocation } from '../types/check.js';
import { scrubCheckResult } from './audit-runner.js';
import { redactAuthSecretsFromText } from './auth-config.js';
import { formatTargetedRerunCommand, type FixDossierRerunContext } from './format-dossier.js';
import { getScoreAreaForCheckId, SCORE_AREAS, type ScoreAreaId } from './score-summary.js';
import { sanitizeLinesForTerminal } from './terminal-text.js';

/**
 * One problem to fix, in the form an AI assistant works best with: what is wrong, where, the
 * proof, what to do, and how to confirm it is fixed. Every failed check becomes one issue, and the
 * issue's id is the check's id, so it stays the same from one audit to the next.
 */
export interface Issue {
  readonly id: string;
  readonly severity: CheckSeverity;
  readonly area: ScoreAreaId;
  readonly areaLabel: string;
  readonly title: string;
  /** A route, a file or a setting the problem is about. Absent for project-wide problems. */
  readonly target?: string;
  /** Exact files and lines, when the check could say. */
  readonly locations: readonly FindingLocation[];
  /** Proof lines, shortened. Never hold secret values. */
  readonly evidence: readonly string[];
  readonly fixHint: string;
  /** Text to paste into an AI assistant to get this one problem fixed. */
  readonly fixPrompt: string;
  /** Command that runs only this check again. */
  readonly verifyCommand: string;
}

/** The short form for lists: no proof and no prompt, so a long list stays cheap to read. */
export type IssueSummary = Pick<
  Issue,
  'id' | 'severity' | 'area' | 'title' | 'target' | 'locations'
>;

export const MAX_EVIDENCE_LINES = 10;
export const MAX_EVIDENCE_LINE_LENGTH = 200;
const DEFAULT_FIX_HINT = 'Inspect the affected target and resolve the reported issue.';

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
  info: 4,
};

function cutLine(line: string): string {
  return line.length > MAX_EVIDENCE_LINE_LENGTH
    ? `${line.slice(0, MAX_EVIDENCE_LINE_LENGTH - 1)}…`
    : line;
}

function evidenceLines(evidence: string): string[] {
  const lines = sanitizeLinesForTerminal(evidence)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const shown = lines.slice(0, MAX_EVIDENCE_LINES).map(cutLine);
  const more = lines.length - shown.length;
  return more > 0 ? [...shown, `(${String(more)} more lines)`] : shown;
}

function formatLocation(location: FindingLocation): string {
  return location.line !== undefined ? `${location.file}:${String(location.line)}` : location.file;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The text an assistant gets for one issue. Plain, complete on its own, and safe to paste. */
export function formatFixPrompt(issue: Omit<Issue, 'fixPrompt'>, targetPath: string): string {
  const lines = [
    `Fix one problem that CrashBuddy found in the project at ${targetPath}.`,
    '',
    `Problem: ${oneLine(issue.title)}`,
    `Check: ${issue.id} (${issue.severity}, ${issue.areaLabel})`,
    ...(issue.target !== undefined ? [`Where: ${oneLine(issue.target)}`] : []),
    ...(issue.locations.length > 0
      ? [`Files: ${issue.locations.map(formatLocation).join(', ')}`]
      : []),
    ...(issue.evidence.length > 0
      ? ['Evidence:', ...issue.evidence.map((line) => `  ${line}`)]
      : []),
    '',
    `Suggested direction: ${oneLine(issue.fixHint)}`,
    '',
    'Keep the change small and about this problem only. Do not turn the check off, delete tests, or put secrets into code, comments or messages.',
    'When you think it is fixed, run this and make sure the check passes:',
    `  ${issue.verifyCommand}`,
  ];
  return lines.join('\n');
}

/**
 * Turns the failed checks of an audit into issues, worst first. Results are scrubbed here again,
 * so an issue never carries a secret even when the caller passes unscrubbed results.
 */
export function buildIssues(
  results: readonly CheckResult[],
  targetPath: string,
  rerun: FixDossierRerunContext,
  options: { readonly isNextJs?: boolean } = {},
): Issue[] {
  const safeTargetPath = redactAuthSecretsFromText(redactSecretsInText(targetPath), rerun.auth);
  const issues: Issue[] = [];
  for (const raw of results) {
    if (raw.passed) {
      continue;
    }
    const result = scrubCheckResult(raw, rerun.auth);
    const area = getScoreAreaForCheckId(result.id);
    const areaLabel = SCORE_AREAS.find((candidate) => candidate.id === area)?.label ?? area;
    const verifyCommand = formatTargetedRerunCommand({
      targetInput: rerun.targetInput,
      checkId: result.id,
      ...(rerun.url !== undefined ? { url: rerun.url } : {}),
      ...(rerun.port !== undefined ? { port: rerun.port } : {}),
      ...(rerun.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
      ...(rerun.online === true ? { online: true } : {}),
      ...(rerun.mode !== undefined ? { mode: rerun.mode } : {}),
      ...(rerun.noServer !== undefined ? { noServer: rerun.noServer } : {}),
      ...(rerun.noBrowser !== undefined ? { noBrowser: rerun.noBrowser } : {}),
      ...(rerun.noCage === true ? { noCage: true } : {}),
      ...(rerun.cageMemoryMb !== undefined ? { cageMemoryMb: rerun.cageMemoryMb } : {}),
      ...(rerun.ignoreRoutes !== undefined ? { ignoreRoutes: rerun.ignoreRoutes } : {}),
      ...(rerun.authConfigPath !== undefined ? { authConfigPath: rerun.authConfigPath } : {}),
      ...(rerun.auth !== undefined ? { auth: rerun.auth } : {}),
      ...(rerun.plugins !== undefined ? { plugins: rerun.plugins } : {}),
      ...(rerun.platform !== undefined ? { platform: rerun.platform } : {}),
      // Rebuilding only means something for Next.js. Other stacks are started fresh each run.
      ...(options.isNextJs === false ? { forceBuild: false } : {}),
    });
    const withoutPrompt: Omit<Issue, 'fixPrompt'> = {
      id: result.id,
      severity: result.severity,
      area,
      areaLabel,
      title: oneLine(result.summary),
      ...(result.affectedTarget !== undefined ? { target: result.affectedTarget } : {}),
      locations: result.locations ?? [],
      evidence: evidenceLines(result.evidence),
      fixHint: oneLine(result.fixHint ?? DEFAULT_FIX_HINT),
      verifyCommand,
    };
    issues.push({ ...withoutPrompt, fixPrompt: formatFixPrompt(withoutPrompt, safeTargetPath) });
  }
  return issues.sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || compareOrdinal(a.id, b.id),
  );
}

export function summarizeIssue(issue: Issue): IssueSummary {
  return {
    id: issue.id,
    severity: issue.severity,
    area: issue.area,
    title: issue.title,
    ...(issue.target !== undefined ? { target: issue.target } : {}),
    locations: issue.locations,
  };
}
