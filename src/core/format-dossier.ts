import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { checkRequiresServer } from '../checks/catalog.js';
import { compareOrdinal, getFsErrorCode } from '../discovery/fs-utils.js';
import type { AuthConfig } from '../types/auth.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckPlugin, CheckResult, CheckSeverity } from '../types/check.js';
import type { DiscoveredProject } from '../types/discovery.js';
import { type AuditRunResult, scrubCheckResult } from './audit-runner.js';
import { redactAuthSecretsFromText, redactRouteForDisplay } from './auth-config.js';
import type { RunMode } from './run-modes.js';
import { buildScoreSummary, type AreaScore, type CoverageSummary } from './score-summary.js';
import { computeLaunchSurvivalVerdict, type LaunchVerdictTier } from './survival-score.js';
import { sanitizeForTerminal, sanitizeLinesForTerminal } from './terminal-text.js';
import { hasControlChar } from './text-guards.js';

const SEVERITY_ORDER: readonly CheckSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
const UNQUOTED_SHELL_ARG_RE = /^[A-Za-z0-9._/@:,-]+$/;
const AUTHORITY_USERINFO_RE = /\b(https?:\/\/)([^/\s"'?#]+)@/gi;

export interface FixDossierRerunContext {
  readonly targetInput: string;
  readonly url?: string;
  readonly port?: number;
  readonly allowRemoteLoad?: boolean;
  readonly online?: boolean;
  /** Only crazy is carried into re-check commands, because it changes how hard a check pushes. */
  readonly mode?: RunMode;
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly noCage?: boolean;
  readonly cageMemoryMb?: number;
  readonly ignoreRoutes?: readonly string[];
  readonly authConfigPath?: string;
  readonly auth?: AuthConfig;
  readonly plugins?: readonly CheckPlugin[];
  /** Platform whose shell the re-check commands are quoted for. Defaults to the current platform. */
  readonly platform?: NodeJS.Platform;
}

export interface AuditScorecardCounts {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly severities: Readonly<Record<CheckSeverity, number>>;
}

export interface SanitizedDiscoveryReport {
  readonly isNextJs: boolean;
  readonly nextVersion?: string;
  readonly routerType: DiscoveredProject['routerType'];
  readonly hasSrcDir: boolean;
  readonly pageRoutes: readonly {
    readonly urlPath: string;
    readonly router: DiscoveredProject['pageRoutes'][number]['router'];
    readonly isDynamic: boolean;
  }[];
  readonly apiRoutes: readonly {
    readonly urlPath: string;
    readonly router: DiscoveredProject['apiRoutes'][number]['router'];
    readonly methods: DiscoveredProject['apiRoutes'][number]['methods'];
  }[];
  readonly serverActionFiles: readonly string[];
  readonly proxyFile?: string;
  readonly nextConfigFile?: string;
  readonly envFiles: readonly {
    readonly filePath: string;
    readonly keys: readonly string[];
  }[];
  readonly issuesCount: number;
}

/** Version of the JSON report shape. Raise it whenever a field is removed or changes meaning. */
export const JSON_REPORT_SCHEMA_VERSION = 1;

export interface JsonAuditReportPayload {
  readonly schemaVersion: typeof JSON_REPORT_SCHEMA_VERSION;
  readonly targetPath: string;
  readonly effectiveUrl?: string;
  readonly discoveryFailure?: string;
  readonly launchGate: 'PASS' | 'FAIL';
  readonly survivalScore: number;
  readonly verdict: LaunchVerdictTier;
  /** Score per area (security, reliability, performance, quality); `score` is null when nothing ran in that area. */
  readonly areaScores: readonly AreaScore[];
  /** How many checks ran, how many were skipped, and why. */
  readonly coverage: CoverageSummary;
  readonly cleanupFailed: boolean;
  readonly durationMs: number;
  readonly scorecard: AuditScorecardCounts;
  readonly cageTelemetry?: CageTelemetrySummary;
  readonly discovery: SanitizedDiscoveryReport;
  readonly results: readonly CheckResult[];
}

function scrubReportText(value: string, auth?: AuthConfig): string {
  return redactAuthSecretsFromText(redactSecretsInText(value), auth);
}

function scrubUrlForDisplay(rawUrl: string, auth?: AuthConfig): string {
  const withoutAuthorityUserinfo = rawUrl.replace(AUTHORITY_USERINFO_RE, '$1[REDACTED]@');
  return redactRouteForDisplay(scrubReportText(withoutAuthorityUserinfo, auth));
}

function collapseSingleLineMarkdown(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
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

function sanitizeDiscoveryForReport(
  discovery: DiscoveredProject,
  auth?: AuthConfig,
): SanitizedDiscoveryReport {
  return {
    isNextJs: discovery.isNextJs,
    ...(discovery.nextVersion !== undefined
      ? { nextVersion: scrubReportText(discovery.nextVersion, auth) }
      : {}),
    routerType: discovery.routerType,
    hasSrcDir: discovery.hasSrcDir,
    pageRoutes: discovery.pageRoutes.map((route) => ({
      urlPath: scrubReportText(redactRouteForDisplay(route.urlPath), auth),
      router: route.router,
      isDynamic: route.isDynamic,
    })),
    apiRoutes: discovery.apiRoutes.map((apiRoute) => ({
      urlPath: scrubReportText(redactRouteForDisplay(apiRoute.urlPath), auth),
      router: apiRoute.router,
      methods: apiRoute.methods,
    })),
    serverActionFiles: discovery.serverActionFiles.map((filePath) =>
      scrubReportText(filePath, auth),
    ),
    ...(discovery.proxyFile !== undefined
      ? { proxyFile: scrubReportText(discovery.proxyFile, auth) }
      : {}),
    ...(discovery.nextConfigFile !== undefined
      ? { nextConfigFile: scrubReportText(discovery.nextConfigFile, auth) }
      : {}),
    envFiles: discovery.envFiles.map((envFile) => ({
      filePath: scrubReportText(envFile.filePath, auth),
      keys: envFile.keys.map((keyName) => scrubReportText(keyName, auth)),
    })),
    issuesCount: discovery.issues.length,
  };
}

/** Characters that still expand inside double quotes in PowerShell, Git Bash, or cmd.exe. */
const DOUBLE_QUOTE_EXPANSION_RE = /[$`%!^]/;

/**
 * Quotes one argument of a copy-pasted command. POSIX shells and PowerShell accept single quotes,
 * but Windows `cmd.exe` does not, so on Windows prefer double quotes (understood by cmd.exe,
 * PowerShell, and Git Bash) unless the value contains characters that expand inside them.
 */
export function quoteShellArgIfNeeded(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const useWindowsQuotes = platform === 'win32';
  if (value === '') {
    return useWindowsQuotes ? '""' : "''";
  }
  if (UNQUOTED_SHELL_ARG_RE.test(value)) {
    return value;
  }
  if (useWindowsQuotes && !DOUBLE_QUOTE_EXPANSION_RE.test(value)) {
    // Double any backslashes that precede an embedded quote or the closing quote, then escape quotes.
    const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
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
  readonly url?: string;
  readonly port?: number;
  readonly allowRemoteLoad?: boolean;
  readonly online?: boolean;
  readonly mode?: RunMode;
  readonly forceBuild?: boolean;
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly noCage?: boolean;
  readonly cageMemoryMb?: number;
  readonly ignoreRoutes?: readonly string[];
  readonly authConfigPath?: string;
  readonly auth?: AuthConfig;
  readonly plugins?: readonly CheckPlugin[];
  readonly platform?: NodeJS.Platform;
}): string {
  const quote = (value: string): string => quoteShellArgIfNeeded(value, options.platform);
  const cleanTarget = scrubReportText(options.targetInput, options.auth);
  const cleanCheckId = sanitizeForTerminal(options.checkId);
  const trimmedUrl = options.url?.trim();
  const hasExternalUrl = trimmedUrl !== undefined && trimmedUrl !== '';
  const shouldForceBuild =
    options.noServer !== true &&
    !hasExternalUrl &&
    (options.forceBuild ?? checkRequiresServer(options.checkId, options.plugins));
  const parts: string[] = [
    'crashbuddy',
    'run',
    quote(cleanTarget),
    '--only',
    quote(cleanCheckId),
  ];

  if (hasExternalUrl) {
    parts.push('--url', quote(scrubUrlForDisplay(trimmedUrl, options.auth)));
  }
  if (shouldForceBuild) {
    parts.push('--force-build');
  }
  if (options.port !== undefined) {
    parts.push('--port', quote(sanitizeForTerminal(String(options.port))));
  }
  if (options.allowRemoteLoad === true) {
    parts.push('--allow-remote-load');
  }
  if (options.online === true) {
    parts.push('--online');
  }
  if (options.mode === 'crazy') {
    parts.push('--mode', 'crazy');
  }
  if (options.noServer === true) {
    parts.push('--no-server');
  }
  if (options.noBrowser === true) {
    parts.push('--no-browser');
  }
  if (options.noCage === true) {
    parts.push('--no-cage');
  }
  if (options.cageMemoryMb !== undefined) {
    parts.push('--cage-memory-mb', String(options.cageMemoryMb));
  }
  if (options.ignoreRoutes !== undefined && options.ignoreRoutes.length > 0) {
    const cleanRoutes = options.ignoreRoutes
      .map((route) => scrubReportText(redactRouteForDisplay(route), options.auth))
      .join(',');
    parts.push('--ignore-routes', quote(cleanRoutes));
  }
  if (options.authConfigPath !== undefined && options.authConfigPath.trim() !== '') {
    parts.push(
      '--auth-config',
      quote(scrubReportText(options.authConfigPath.trim(), options.auth)),
    );
  }

  return parts.join(' ');
}

/**
 * Builds the deterministic, secret-redacted JSON audit report object shared by CLI `--json` and MCP tools.
 */
export function buildJsonAuditReportPayload(
  audit: AuditRunResult,
  auth?: AuthConfig,
): JsonAuditReportPayload {
  const scrubbedResults = audit.results.map((result) => scrubCheckResult(result, auth));
  const scorecard = computeScorecard(scrubbedResults);
  const survival = computeLaunchSurvivalVerdict(scrubbedResults);
  const safeEffectiveUrl =
    audit.effectiveUrl !== undefined ? scrubReportText(audit.effectiveUrl, auth) : undefined;
  const safeDiscoveryFailure =
    audit.discoveryFailure !== undefined
      ? scrubReportText(audit.discoveryFailure, auth)
      : undefined;

  const scoreSummary = buildScoreSummary(scrubbedResults);

  return {
    schemaVersion: JSON_REPORT_SCHEMA_VERSION,
    targetPath: scrubReportText(audit.targetPath, auth),
    ...(safeEffectiveUrl !== undefined ? { effectiveUrl: safeEffectiveUrl } : {}),
    ...(safeDiscoveryFailure !== undefined ? { discoveryFailure: safeDiscoveryFailure } : {}),
    launchGate: audit.launchGatePassed ? 'PASS' : 'FAIL',
    survivalScore: survival.survivalScore,
    verdict: survival.verdict,
    areaScores: scoreSummary.areas,
    coverage: scoreSummary.coverage,
    cleanupFailed: audit.cleanupFailed,
    durationMs: audit.durationMs,
    scorecard,
    ...(audit.cageTelemetry !== undefined ? { cageTelemetry: audit.cageTelemetry } : {}),
    discovery: sanitizeDiscoveryForReport(audit.discovery, auth),
    results: scrubbedResults,
  };
}

/**
 * Formats an AuditRunResult into a deterministic, secret-redacted JSON report string for `--json` and MCP output.
 */
export function formatJsonAuditReport(audit: AuditRunResult, auth?: AuthConfig): string {
  return `${JSON.stringify(buildJsonAuditReportPayload(audit, auth), null, 2)}\n`;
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
  const survival = computeLaunchSurvivalVerdict(scrubbedResults);
  const safeTargetPath = scrubReportText(audit.targetPath, rerunContext.auth);
  const gateStatus = audit.launchGatePassed ? 'PASS' : 'FAIL';

  const sections: string[] = [
    '# CrashBuddy Fix Dossier',
    '',
    `- **Target**: ${formatInlineCode(safeTargetPath)}`,
    `- **Launch Gate**: ${gateStatus}`,
    `- **Survival Score**: ${String(survival.survivalScore)}/100 (${survival.verdict})`,
    ...(audit.cageTelemetry !== undefined && audit.cageTelemetry.sampleCount > 0
      ? [
          `- **Cage Telemetry**: Peak Heap ${audit.cageTelemetry.peakHeapMb.toFixed(1)} MB / ${String(audit.cageTelemetry.memoryLimitMb)} MB | Max Event-Loop p99 Lag ${audit.cageTelemetry.maxEventLoopP99Ms.toFixed(1)} ms`,
        ]
      : []),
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
      const summaryLine = collapseSingleLineMarkdown(item.summary);
      const fixHintLine = collapseSingleLineMarkdown(
        item.fixHint ?? 'Inspect the affected target and resolve the reported issue.',
      );
      const proofLines = sanitizeLinesForTerminal(item.evidence)
        .map((line) => line.trimEnd())
        .filter((line) => line.trim() !== '');
      const proofBody =
        proofLines.length === 0
          ? '(no proof captured)'
          : proofLines.length === 1
            ? (proofLines[0] ?? '(no proof captured)')
            : proofLines.map((line) => `- ${line}`).join('\n');
      const proofFence = buildSafeCodeFence(proofBody);
      const rerunCommand = formatTargetedRerunCommand({
        targetInput: rerunContext.targetInput,
        checkId: item.id,
        ...(rerunContext.url !== undefined ? { url: rerunContext.url } : {}),
        ...(rerunContext.port !== undefined ? { port: rerunContext.port } : {}),
        ...(rerunContext.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
        ...(rerunContext.online === true ? { online: true } : {}),
        ...(rerunContext.mode !== undefined ? { mode: rerunContext.mode } : {}),
        ...(rerunContext.noServer !== undefined ? { noServer: rerunContext.noServer } : {}),
        ...(rerunContext.noBrowser !== undefined ? { noBrowser: rerunContext.noBrowser } : {}),
        ...(rerunContext.noCage === true ? { noCage: true } : {}),
        ...(rerunContext.cageMemoryMb !== undefined
          ? { cageMemoryMb: rerunContext.cageMemoryMb }
          : {}),
        ...(rerunContext.ignoreRoutes !== undefined
          ? { ignoreRoutes: rerunContext.ignoreRoutes }
          : {}),
        ...(rerunContext.authConfigPath !== undefined
          ? { authConfigPath: rerunContext.authConfigPath }
          : {}),
        ...(rerunContext.auth !== undefined ? { auth: rerunContext.auth } : {}),
        ...(rerunContext.plugins !== undefined ? { plugins: rerunContext.plugins } : {}),
        ...(rerunContext.platform !== undefined ? { platform: rerunContext.platform } : {}),
        // Rebuilding only means something for Next.js. Other stacks are started fresh each run.
        ...(audit.discovery.isNextJs ? {} : { forceBuild: false }),
      });
      const rerunFence = buildSafeCodeFence(rerunCommand);

      sections.push(
        '',
        `### [${severity.toUpperCase()}] ${item.id}`,
        '',
        `- **Summary**: ${summaryLine}`,
        `- **Affected Target**: ${targetLine}`,
        ...(item.locations !== undefined && item.locations.length > 0
          ? [
              `- **Locations**: ${item.locations
                .map((location) =>
                  formatInlineCode(
                    location.line !== undefined ? `${location.file}:${String(location.line)}` : location.file,
                  ),
                )
                .join(', ')}`,
            ]
          : []),
        `- **Fix Hint**: ${fixHintLine}`,
        '- **Proof**:',
        `  ${proofFence}text`,
        ...proofBody.split('\n').map((line) => `  ${line}`),
        `  ${proofFence}`,
        '- **Verify Fix**:',
        `${rerunFence}bash`,
        rerunCommand,
        rerunFence,
      );
    }
  }

  return `${sections.join('\n')}\n`;
}

export interface ValidateDossierPathOptions {
  readonly statPath?: (path: string) => Promise<{ isDirectory(): boolean }>;
}

interface DossierAncestorEnotdir {
  readonly path: string;
  readonly error: unknown;
}

async function validateDossierAncestors(
  resolvedPath: string,
  statPath: (path: string) => Promise<{ isDirectory(): boolean }>,
  initialEnotdir?: DossierAncestorEnotdir,
): Promise<void> {
  let enotdirFailure: DossierAncestorEnotdir | undefined = initialEnotdir;
  let currentDir = dirname(resolvedPath);

  for (;;) {
    let ancestorStat: { isDirectory(): boolean } | undefined;
    try {
      ancestorStat = await statPath(currentDir);
    } catch (ancestorError: unknown) {
      const code = getFsErrorCode(ancestorError);
      if (code === 'ENOTDIR') {
        enotdirFailure = { path: currentDir, error: ancestorError };
      } else if (code !== 'ENOENT') {
        const errorCode = code ?? 'STAT_ERROR';
        throw new Error(
          `Unable to inspect --dossier parent directory "${sanitizeForTerminal(currentDir)}" (${sanitizeForTerminal(errorCode)}).`,
          { cause: ancestorError },
        );
      }
    }

    if (ancestorStat !== undefined) {
      if (!ancestorStat.isDirectory()) {
        throw new Error(
          `--dossier parent path "${sanitizeForTerminal(currentDir)}" is not a directory.`,
          enotdirFailure !== undefined ? { cause: enotdirFailure.error } : undefined,
        );
      }
      if (enotdirFailure !== undefined) {
        throw new Error(
          `--dossier parent path "${sanitizeForTerminal(enotdirFailure.path)}" is not a directory (ENOTDIR).`,
          { cause: enotdirFailure.error },
        );
      }
      return;
    }

    const nextParent = dirname(currentDir);
    if (nextParent === currentDir) {
      if (enotdirFailure !== undefined) {
        throw new Error(
          `--dossier parent path "${sanitizeForTerminal(enotdirFailure.path)}" is not a directory (ENOTDIR).`,
          { cause: enotdirFailure.error },
        );
      }
      return;
    }
    currentDir = nextParent;
  }
}

/**
 * Validates that a `--dossier` output path contains no control/NUL chars and does not point to an
 * existing directory (or beneath an existing non-directory ancestor).
 */
export async function validateDossierFilePath(
  filePath: string,
  options?: ValidateDossierPathOptions,
): Promise<string> {
  if (hasControlChar(filePath)) {
    throw new Error('--dossier file path cannot contain control or NUL characters.');
  }

  const trimmed = filePath.trim();
  if (trimmed === '') {
    throw new Error('--dossier file path cannot be empty.');
  }

  const statPath = options?.statPath ?? stat;
  const resolvedPath = resolve(trimmed);
  let existing: { isDirectory(): boolean } | undefined;
  let initialEnotdir: DossierAncestorEnotdir | undefined;

  try {
    existing = await statPath(resolvedPath);
  } catch (statError: unknown) {
    const code = getFsErrorCode(statError);
    if (code === 'ENOTDIR') {
      initialEnotdir = { path: dirname(resolvedPath), error: statError };
    } else if (code !== 'ENOENT') {
      const errorCode = code ?? 'STAT_ERROR';
      throw new Error(
        `Unable to inspect --dossier path "${sanitizeForTerminal(resolvedPath)}" (${sanitizeForTerminal(errorCode)}).`,
        { cause: statError },
      );
    }
  }

  if (existing !== undefined && existing.isDirectory()) {
    throw new Error(
      `--dossier path "${sanitizeForTerminal(resolvedPath)}" is a directory; provide a file path.`,
    );
  }

  await validateDossierAncestors(resolvedPath, statPath, initialEnotdir);
  return resolvedPath;
}

/**
 * Writes the Markdown Fix Dossier to disk, creating parent directories if needed.
 */
export async function writeFixDossier(filePath: string, content: string): Promise<string> {
  const resolvedPath = await validateDossierFilePath(filePath);
  try {
    await mkdir(dirname(resolvedPath), { recursive: true });
    await writeFile(resolvedPath, content, 'utf8');
  } catch (writeError: unknown) {
    const code = getFsErrorCode(writeError) ?? 'WRITE_ERROR';
    throw new Error(
      `Failed to write Fix Dossier to "${sanitizeForTerminal(resolvedPath)}" (${sanitizeForTerminal(code)}).`,
      { cause: writeError },
    );
  }
  return resolvedPath;
}
