import { join } from 'node:path';
import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { compareOrdinal, readTextFile, type IssueSink } from '../../discovery/fs-utils.js';
import type { CheckContext, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import {
  createGitignoreMatcher,
  type GitignoreFileInput,
  type GitignoreMatcher,
} from './gitignore.js';

/** Maximum number of files a single project check may read. */
export const MAX_SCANNED_FILES = 2000;

/** Maximum number of individual findings printed in result evidence. */
export const MAX_EVIDENCE_FINDINGS = 10;

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'composer.lock',
  'pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'gemfile.lock',
  'go.sum',
  'cargo.lock',
]);

const ENV_TEMPLATE_SUFFIXES = ['.example', '.sample', '.template', '.dist', '.defaults'] as const;

const SEVERITY_PRIORITY: Readonly<Record<CheckSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

export interface BoundedFileEntry {
  readonly relPath: string;
  readonly content: string;
}

export interface BoundedScanSummary {
  readonly scannedCount: number;
  readonly capHit: boolean;
  readonly partial: boolean;
}

export interface LoadedProjectGitignore {
  readonly matcher: GitignoreMatcher;
  readonly gitignorePaths: readonly string[];
  readonly hasRootGitignore: boolean;
  readonly rootGitignoreContent: string | undefined;
  readonly scannedCount: number;
  readonly partial: boolean;
}

/** Returns the file name portion of a POSIX relative path. */
export function getBaseName(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? relPath : relPath.slice(slash + 1);
}

/** Returns the directory portion of a POSIX relative path, or '' for root files. */
export function getDirName(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? '' : relPath.slice(0, slash);
}

/** Returns the folder depth of a POSIX relative path (0 for root files). */
export function getPathDepth(relPath: string): number {
  let depth = 0;
  for (let i = 0; i < relPath.length; i += 1) {
    if (relPath[i] === '/') {
      depth += 1;
    }
  }
  return depth;
}

/** Returns the lowercase file extension without leading dot, or '' when absent. */
export function getExtension(relPath: string): string {
  const base = getBaseName(relPath);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return '';
  }
  return base.slice(dot + 1).toLowerCase();
}

/** Returns true when a file is a known dependency lockfile. */
export function isLockfile(relPath: string): boolean {
  return LOCKFILE_NAMES.has(getBaseName(relPath).toLowerCase());
}

/** Returns true when a file is a minified bundle or source map. */
export function isMinifiedOrMapFile(relPath: string): boolean {
  const lower = getBaseName(relPath).toLowerCase();
  return (
    lower.endsWith('.min.js') ||
    lower.endsWith('.min.mjs') ||
    lower.endsWith('.min.cjs') ||
    lower.endsWith('.min.css') ||
    lower.endsWith('.map')
  );
}

/** Returns true when an env filename is a non-secret template/example file. */
export function isEnvTemplateName(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  return ENV_TEMPLATE_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * Returns true for real `.env`, `.env.<anything>`, and `*.env` filenames, excluding
 * `.example`, `.sample`, `.template`, `.dist`, and `.defaults` templates.
 */
export function isRealEnvFileName(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  if (isEnvTemplateName(lower)) {
    return false;
  }
  return (
    lower === '.env' ||
    (lower.startsWith('.env.') && lower.length > 5) ||
    (lower.endsWith('.env') && lower.length > 4)
  );
}

/** Returns true for `Dockerfile`, `Dockerfile.*`, and `*.Dockerfile` names. */
export function isDockerfileName(baseName: string): boolean {
  const lower = baseName.toLowerCase();
  return (
    lower === 'dockerfile' ||
    (lower.startsWith('dockerfile.') && lower.length > 'dockerfile.'.length) ||
    (lower.endsWith('.dockerfile') && lower.length > '.dockerfile'.length)
  );
}

/** Returns true for `docker-compose*.y*ml` and `compose*.y*ml` names. */
export function isComposeFileName(baseName: string): boolean {
  return /^(?:docker-)?compose[^/]*\.ya?ml$/i.test(baseName);
}

/** Filters `projectFiles` using `predicate` and returns deterministically sorted paths. */
export function filterProjectFiles(
  projectFiles: readonly string[],
  predicate: (relPath: string) => boolean,
): string[] {
  return projectFiles.filter(predicate).sort(compareOrdinal);
}

/** Splits file contents into lines, handling both LF and CRLF endings cleanly. */
export function splitLines(content: string): string[] {
  return content.split(/\r?\n/);
}

/** Calls `visitor` for each line in `content` with a 1-based line number. */
export function iterateLines(
  content: string,
  visitor: (line: string, lineNumber: number) => void,
): void {
  const lines = splitLines(content);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line !== undefined) {
      visitor(line, i + 1);
    }
  }
}

/**
 * Reads up to `maxFiles` files from `relPaths`, checking `ctx.signal` on every iteration.
 * Unreadable or oversized files are skipped safely.
 */
export async function forEachBoundedFile(
  ctx: CheckContext,
  relPaths: readonly string[],
  visitor: (file: BoundedFileEntry) => void | Promise<void>,
  maxFiles: number = MAX_SCANNED_FILES,
): Promise<BoundedScanSummary> {
  const sorted = [...relPaths].sort(compareOrdinal);
  const limit = Math.min(sorted.length, maxFiles);
  let scannedCount = 0;

  for (let i = 0; i < limit; i += 1) {
    throwIfAborted(ctx.signal);
    const relPath = sorted[i];
    if (relPath === undefined) {
      continue;
    }
    const issues: IssueSink = [];
    const content = await readTextFile(join(ctx.discovery.rootDir, relPath), issues);
    if (content === undefined) {
      continue;
    }
    scannedCount += 1;
    await visitor({ relPath, content });
  }

  const capHit = sorted.length > maxFiles;
  const partial = ctx.discovery.projectFilesTruncated || capHit;
  return { scannedCount, capHit, partial };
}

/** Loads all `.gitignore` files present in `ctx.discovery.projectFiles` into a single matcher. */
export async function loadProjectGitignore(
  ctx: CheckContext,
  maxFiles: number = MAX_SCANNED_FILES,
): Promise<LoadedProjectGitignore> {
  const gitignorePaths = filterProjectFiles(
    ctx.discovery.projectFiles,
    (relPath) => getBaseName(relPath) === '.gitignore',
  );
  const hasRootGitignore = gitignorePaths.includes('.gitignore');
  const entries: GitignoreFileInput[] = [];
  let rootGitignoreContent: string | undefined;

  const scan = await forEachBoundedFile(
    ctx,
    gitignorePaths,
    ({ relPath, content }) => {
      entries.push({ dir: getDirName(relPath), content });
      if (relPath === '.gitignore') {
        rootGitignoreContent = content;
      }
    },
    maxFiles,
  );

  return {
    matcher: createGitignoreMatcher(entries),
    gitignorePaths,
    hasRootGitignore,
    rootGitignoreContent,
    scannedCount: scan.scannedCount,
    partial: scan.partial,
  };
}

/** Returns the highest severity in `severities` (defaults to 'info'). */
export function highestSeverity(severities: readonly CheckSeverity[]): CheckSeverity {
  let best: CheckSeverity = 'info';
  for (const severity of severities) {
    if (SEVERITY_PRIORITY[severity] > SEVERITY_PRIORITY[best]) {
      best = severity;
    }
  }
  return best;
}

/** Formats up to 10 findings with `+N more` overflow and optional partial-scan note. */
export function formatCappedEvidence(
  findings: readonly string[],
  partial: boolean,
  extraNotes: readonly string[] = [],
): string {
  const lines = findings.slice(0, MAX_EVIDENCE_FINDINGS).map((line) => sanitizeForTerminal(line));
  if (findings.length > MAX_EVIDENCE_FINDINGS) {
    lines.push(`+${findings.length - MAX_EVIDENCE_FINDINGS} more`);
  }
  for (const note of extraNotes) {
    if (note.trim() !== '') {
      lines.push(sanitizeForTerminal(note));
    }
  }
  if (partial) {
    lines.push('Note: scan was partial because project file limits were reached.');
  }
  return lines.join('\n');
}

/** Builds a standardized skipped `CheckResult`. */
export function makeSkippedResult(id: string, startedAt: number, reason: string): CheckResult {
  return {
    id,
    passed: true,
    skipped: true,
    severity: 'info',
    summary: `Skipped: ${sanitizeForTerminal(reason)}`,
    evidence: '',
    durationMs: elapsedMs(startedAt),
  };
}

/** Builds a standardized passing `CheckResult`. */
export function makePassResult(
  id: string,
  startedAt: number,
  summary: string,
  evidence: string,
): CheckResult {
  return {
    id,
    passed: true,
    severity: 'info',
    summary: sanitizeForTerminal(summary),
    evidence: sanitizeForTerminal(evidence),
    durationMs: elapsedMs(startedAt),
  };
}
