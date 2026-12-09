import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { isPlaceholderSecret, scanTextForSecrets } from '../browser/secret-scanner.js';
import { elapsedMs } from '../http-probe.js';
import { toLocations } from './findings.js';
import {
  filterProjectFiles,
  forEachBoundedFile,
  formatCappedEvidence,
  getBaseName,
  highestSeverity,
  isRealEnvFileName,
  loadProjectGitignore,
  MAX_EVIDENCE_FINDINGS,
  MAX_SCANNED_FILES,
  makePassResult,
  splitLines,
} from './project-files.js';

const CHECK_ID = 'config/committed-env-files';

const ENV_ASSIGNMENT_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;
const SECRET_ENV_KEY_RE = /(?:^|_)(?:PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE_KEY|API_KEY)(?:_|$)/i;
const NON_SECRET_ENV_SUFFIX_RE =
  /_(?:MIN_LENGTH|MAX_LENGTH|LENGTH|POLICY|TTL|EXPIRY|TIMEOUT|HEADER|PARAM|ENABLED|DISABLED|NAME)$/i;
const PLACEHOLDER_ENV_VALUE_RE =
  /^(?:<[^>]+>|\[[^\]]+\]|\{\{[^}]+\}\}|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|changeme|placeholder|example|dummy|todo|tbd|none|null|undefined|replace[-_].*|your[-_].*|\*+|x{3,}|_+|-+)$/i;

interface EnvFinding {
  readonly relPath: string;
  readonly line: number;
  readonly severity: CheckSeverity;
  readonly message: string;
}

function extractEnvValue(rawRhs: string): string {
  const trimmed = rawRhs.trim();
  if (trimmed.length === 0) {
    return '';
  }

  const quote = trimmed[0];
  if (quote === '"' || quote === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === undefined) {
        break;
      }
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next !== undefined) {
          out += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        return out.trim();
      }
      out += ch;
    }
    return out.trim();
  }

  const commentIdx = trimmed.search(/\s+#/);
  const unquoted = commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx);
  return unquoted.trim();
}

function isPlaceholderEnvValue(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return true;
  }
  return isPlaceholderSecret(trimmed) || PLACEHOLDER_ENV_VALUE_RE.test(trimmed);
}

function isSecretNamedEnvKey(key: string): boolean {
  return SECRET_ENV_KEY_RE.test(key) && !NON_SECRET_ENV_SUFFIX_RE.test(key);
}

function inspectEnvContent(relPath: string, content: string, signal?: AbortSignal): EnvFinding[] {
  const findings: EnvFinding[] = [];
  const lines = splitLines(content);

  for (let i = 0; i < lines.length; i += 1) {
    throwIfAborted(signal);
    const rawLine = lines[i];
    if (rawLine === undefined) {
      continue;
    }
    const lineNumber = i + 1;
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const directFindings = scanTextForSecrets(rawLine, `${relPath}:${String(lineNumber)}`);
    for (const secret of directFindings) {
      findings.push({
        relPath,
        line: lineNumber,
        severity: 'critical',
        message: `${relPath}:${String(lineNumber)}  ${secret.kind} (${secret.redacted})`,
      });
    }

    if (directFindings.length > 0) {
      continue;
    }

    const assignment = ENV_ASSIGNMENT_RE.exec(trimmed);
    if (assignment === null) {
      continue;
    }
    const key = assignment[1];
    const rhs = assignment[2] ?? '';
    if (key === undefined || !isSecretNamedEnvKey(key)) {
      continue;
    }
    const value = extractEnvValue(rhs);
    if (!isPlaceholderEnvValue(value)) {
      findings.push({
        relPath,
        line: lineNumber,
        severity: 'critical',
        message: `${relPath}:${String(lineNumber)}  ${key} has a non-empty secret value`,
      });
    }
  }

  return findings;
}

/** Flags real `.env` files that are not ignored by `.gitignore`. */
export const committedEnvFilesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Committed .env files',
  category: 'config',
  description:
    'Checks that real .env files are ignored by .gitignore so credentials are not committed.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const envPaths = filterProjectFiles(ctx.discovery.projectFiles, (relPath) =>
      isRealEnvFileName(getBaseName(relPath)),
    );

    if (envPaths.length === 0) {
      const evidence = ctx.discovery.projectFilesTruncated
        ? formatCappedEvidence(['No real .env files found in scanned files.'], true)
        : 'No real .env files found in project files.';
      return makePassResult(CHECK_ID, startedAt, 'No .env files found', evidence);
    }

    const gitignore = await loadProjectGitignore(ctx);
    const unignoredPaths: string[] = [];
    const ignoredPaths: string[] = [];

    for (const envPath of envPaths) {
      throwIfAborted(ctx.signal);
      if (gitignore.matcher.isIgnored(envPath)) {
        ignoredPaths.push(envPath);
      } else {
        unignoredPaths.push(envPath);
      }
    }

    if (unignoredPaths.length === 0) {
      const summaryLines = ignoredPaths.map((path) => `${path}  ignored by .gitignore`);
      return makePassResult(
        CHECK_ID,
        startedAt,
        `All ${String(ignoredPaths.length)} .env file(s) are ignored by .gitignore.`,
        formatCappedEvidence(summaryLines, gitignore.partial),
      );
    }

    const findings: EnvFinding[] = [];
    const inspectedPaths = new Set<string>();
    const remainingBudget = Math.max(0, MAX_SCANNED_FILES - gitignore.scannedCount);

    const envScan = await forEachBoundedFile(
      ctx,
      unignoredPaths,
      ({ relPath, content }) => {
        inspectedPaths.add(relPath);
        const fileFindings = inspectEnvContent(relPath, content, ctx.signal);
        if (fileFindings.length > 0) {
          findings.push(...fileFindings);
        } else {
          findings.push({
            relPath,
            line: 1,
            severity: 'high',
            message: `${relPath}:1  not ignored by .gitignore`,
          });
        }
      },
      remainingBudget,
    );

    for (const relPath of unignoredPaths) {
      throwIfAborted(ctx.signal);
      if (!inspectedPaths.has(relPath)) {
        findings.push({
          relPath,
          line: 1,
          severity: 'high',
          message: `${relPath}:1  not ignored by .gitignore (file could not be read)`,
        });
      }
    }

    findings.sort((a, b) => compareOrdinal(a.relPath, b.relPath) || a.line - b.line);

    const severity = highestSeverity(findings.map((finding) => finding.severity));
    const partial = gitignore.partial || envScan.partial;
    const affectedTargets = unignoredPaths
      .slice(0, MAX_EVIDENCE_FINDINGS)
      .map((path) => sanitizeForTerminal(path));
    const affectedTarget =
      unignoredPaths.length > MAX_EVIDENCE_FINDINGS
        ? `${affectedTargets.join(', ')}, +${String(unignoredPaths.length - MAX_EVIDENCE_FINDINGS)} more`
        : affectedTargets.join(', ');

    return {
      id: CHECK_ID,
      passed: false,
      severity,
      summary: `Found ${String(unignoredPaths.length)} unignored .env file(s) at risk of being committed.`,
      evidence: formatCappedEvidence(
        findings.map((finding) => finding.message),
        partial,
      ),
      affectedTarget,
      locations: toLocations(findings),
      fixHint:
        'Add .env and .env.* to your root .gitignore (keeping !.env.example if needed), untrack any committed .env files with git rm --cached, and rotate any exposed secrets.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
