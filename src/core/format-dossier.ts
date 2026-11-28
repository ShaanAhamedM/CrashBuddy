import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { compareOrdinal } from '../discovery/fs-utils.js';
import type { AuthConfig } from '../types/auth.js';
import type { CheckResult, CheckSeverity } from '../types/check.js';
import type { DiscoveredProject } from '../types/discovery.js';
import { type AuditRunResult, scrubCheckResult } from './audit-runner.js';
import { redactAuthSecretsFromText, redactRouteForDisplay } from './auth-config.js';
import { sanitizeForTerminal } from './terminal-text.js';

const SEVERITY_ORDER: readonly CheckSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const UNQUOTED_SHELL_ARG_RE = /^[A-Za-z0-9._/@:,-]+$/;

export interface FixDossierRerunContext {
  readonly targetInput: string;
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly ignoreRoutes?: readonly string[];
  readonly authConfigPath?: string;
  readonly auth?: AuthConfig;
}

interface AuditScorecardCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly severities: Readonly<Record<CheckSeverity, number>>;
}

function computeScorecard(results: readonly CheckResult[]): AuditScorecardCounts {
  const severities: Record<CheckSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
  };

  let passed = 0;
  let failed = 0;
  let skipped = 0;

  for (const result of results) {
    if (!result.passed) {
      failed += 1;
      severities[result.severity] += 1;
    } else if (result.skipped === true) {
      skipped += 1;
    } else {
      passed += 1;
    }
  }

  return {
    total: results.length,
    passed,
    failed,
    skipped,
    severities,
  };
}

function sanitizeDiscoveryForReport(discovery: DiscoveredProject): Record<string, unknown> {
  return {
    isNextJs: discovery.isNextJs,
    ...(discovery.nextVersion !== undefined
      ? { nextVersion: sanitizeForTerminal(discovery.nextVersion) }
      : {}),
    routerType: discovery.routerType,
    hasSrcDir: discovery.hasSrcDir,
    pageRoutes: discovery.pageRoutes.map((route) => ({
      urlPath: redactRouteForDisplay(route.urlPath),
      router: route.router,
      isDynamic: route.isDynamic,
    })),
    apiRoutes: discovery.apiRoutes.map((apiRoute) => ({
      urlPath: redactRouteForDisplay(apiRoute.urlPath),
      router: apiRoute.router,
      methods: apiRoute.methods,
    })),
    serverActionFiles: discovery.serverActionFiles.map((filePath) => sanitizeForTerminal(filePath)),
    ...(discovery.proxyFile !== undefined
      ? { proxyFile: sanitizeForTerminal(discovery.proxyFile) }
      : {}),
    ...(discovery.nextConfigFile !== undefined
      ? { nextConfigFile: sanitizeForTerminal(discovery.nextConfigFile) }
      : {}),
    envFiles: discovery.envFiles.map((envFile) => ({
      filePath: sanitizeForTerminal(envFile.filePath),
      keys: envFile.keys.map((keyName) => sanitizeForTerminal(keyName)),
    })),
    issuesCount: discovery.issues.length,
  };
}

function quoteShellArgIfNeeded(value: string): string {
  if (value === '') {
    return "''";
  }
  if (UNQUOTED_SHELL_ARG_RE.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function longestBacktickRun(text: string): number {
  let maxBacktickRun = 0;
  let currentRun = 0;
  for (const ch of text) {
    if (ch === '`') {
      currentRun += 1;
      if (currentRun > maxBacktickRun) {
        maxBacktickRun = currentRun;
      }
    } else {
      currentRun = 0;
    }
  }
  return maxBacktickRun;
}

function buildSafeCodeFence(text: string): string {
  return '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
}

function formatInlineCode(text: string): string {
  const maxRun = longestBacktickRun(text);
  if (maxRun === 0) {
    return `\`${text}\``;
  }
  const ticks = '`'.repeat(maxRun + 1);
  return `${ticks} ${text} ${ticks}`;
}

/**
 * Builds an agent-ready targeted CLI re-run command for verifying a specific check without leaking inline credentials.
 */
export function formatTargetedRerunCommand(options: {
  readonly targetInput: string;
  readonly checkId: string;
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly ignoreRoutes?: readonly string[];
  readonly authConfigPath?: string;
}): string {
  const cleanTarget = redactAuthSecretsFromText(redactSecretsInText(options.targetInput));
  const cleanCheckId = sanitizeForTerminal(options.checkId);
  const parts: string[] = [
    'crashtest',
    'run',
    quoteShellArgIfNeeded(cleanTarget),
    '--only',
    quoteShellArgIfNeeded(cleanCheckId),
  ];

  if (options.noServer === true) {
    parts.push('--no-server');
  }
  if (options.noBrowser === true) {
    parts.push('--no-browser');
  }
  if (options.ignoreRoutes !== undefined && options.ignoreRoutes.length > 0) {
    const cleanRoutes = options.ignoreRoutes
      .map((route) => redactRouteForDisplay(route))
      .join(',');
    parts.push('--ignore-routes', quoteShellArgIfNeeded(cleanRoutes));
  }
  if (options.authConfigPath !== undefined && options.authConfigPath.trim() !== '') {
    parts.push(
      '--auth-config',
      quoteShellArgIfNeeded(sanitizeForTerminal(options.authConfigPath.trim())),
    );
  }

  return parts.join(' ');
}

/**
 * Formats an AuditRunResult into a deterministic, secret-redacted JSON report string for `--json` and MCP output.
 */
export function formatJsonAuditReport(audit: AuditRunResult, auth?: AuthConfig): string {
  const scrubbedResults = audit.results.map((result) => scrubCheckResult(result, auth));
  const scorecard = computeScorecard(scrubbedResults);
  const safeEffectiveUrl =
    audit.effectiveUrl !== undefined
      ? redactAuthSecretsFromText(redactSecretsInText(audit.effectiveUrl), auth)
      : undefined;

  const payload = {
    targetPath: redactAuthSecretsFromText(redactSecretsInText(audit.targetPath), auth),
    ...(safeEffectiveUrl !== undefined ? { effectiveUrl: safeEffectiveUrl } : {}),
    launchGate: audit.launchGatePassed ? 'PASS' : 'FAIL',
    cleanupFailed: audit.cleanupFailed,
    durationMs: audit.durationMs,
    scorecard,
    discovery: sanitizeDiscoveryForReport(audit.discovery),
    results: scrubbedResults,
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Formats an agent-ready Markdown Fix Dossier grouped strictly by severity (`critical` -> `high` -> `medium` -> `low`).
 */
export function formatFixDossier(
  audit: AuditRunResult,
  rerunContext: FixDossierRerunContext,
): string {
  const scrubbedResults = audit.results.map((result) => scrubCheckResult(result, rerunContext.auth));
  const scorecard = computeScorecard(scrubbedResults);
  const safeTargetPath = redactAuthSecretsFromText(
    redactSecretsInText(audit.targetPath),
    rerunContext.auth,
  );
  const gateStatus = audit.launchGatePassed ? 'PASS' : 'FAIL';

  const sections: string[] = [
    '# CrashTest Fix Dossier',
    '',
    `- **Target**: ${formatInlineCode(safeTargetPath)}`,
    `- **Launch Gate**: ${gateStatus}`,
    `- **Scorecard**: ${String(scorecard.passed)} passed, ${String(scorecard.failed)} failed, ${String(scorecard.skipped)} skipped (critical=${String(scorecard.severities.critical)}, high=${String(scorecard.severities.high)}, medium=${String(scorecard.severities.medium)}, low=${String(scorecard.severities.low)})`,
  ];

  const failedResults = scrubbedResults.filter((result) => !result.passed);
  if (failedResults.length === 0) {
    sections.push('', '## All Executed Checks Passed', '', 'No failing checks were detected in this run.');
    return `${sections.join('\n')}\n`;
  }

  for (const severity of SEVERITY_ORDER) {
    const group = failedResults
      .filter((result) => result.severity === severity)
      .sort((a, b) => compareOrdinal(a.id, b.id));
    if (group.length === 0) {
      continue;
    }

    sections.push('', `## ${severity.toUpperCase()} (${String(group.length)})`);

    for (const item of group) {
      const targetLine =
        item.affectedTarget !== undefined ? formatInlineCode(item.affectedTarget) : '(project-wide)';
      const fixHint =
        item.fixHint ?? 'Inspect the affected target and resolve the reported issue.';
      const proofText = item.evidence.trim() !== '' ? item.evidence : '(no proof captured)';
      const proofFence = buildSafeCodeFence(proofText);
      const rerunCommand = formatTargetedRerunCommand({
        targetInput: rerunContext.targetInput,
        checkId: item.id,
        ...(rerunContext.noServer !== undefined ? { noServer: rerunContext.noServer } : {}),
        ...(rerunContext.noBrowser !== undefined ? { noBrowser: rerunContext.noBrowser } : {}),
        ...(rerunContext.ignoreRoutes !== undefined
          ? { ignoreRoutes: rerunContext.ignoreRoutes }
          : {}),
        ...(rerunContext.authConfigPath !== undefined
          ? { authConfigPath: rerunContext.authConfigPath }
          : {}),
      });

      sections.push(
        '',
        `### [${severity.toUpperCase()}] ${item.id}`,
        '',
        `- **Summary**: ${item.summary}`,
        `- **Affected Target**: ${targetLine}`,
        `- **Fix Hint**: ${fixHint}`,
        '- **Proof**:',
        `${proofFence}text`,
        proofText,
        proofFence,
        '- **Verify Fix**:',
        '```bash',
        rerunCommand,
        '```',
      );
    }
  }

  return `${sections.join('\n')}\n`;
}

/**
 * Writes the Markdown Fix Dossier to disk, creating parent directories if needed.
 */
export async function writeFixDossier(filePath: string, content: string): Promise<string> {
  const trimmed = filePath.trim();
  if (trimmed === '') {
    throw new Error('--dossier file path cannot be empty.');
  }

  const resolvedPath = resolve(trimmed);
  await mkdir(dirname(resolvedPath), { recursive: true });
  await writeFile(resolvedPath, content, 'utf8');
  return resolvedPath;
}
