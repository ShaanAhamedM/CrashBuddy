import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createBrowserSession, type BrowserSession } from '../checks/browser/launcher.js';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { parseHttpBaseUrl } from '../checks/http-probe.js';
import { DEFAULT_CHECK_PLUGINS } from '../checks/index.js';
import { parseIgnoreRoutesOption } from '../checks/route-filter.js';
import { getFsErrorCode, isFsMissingError } from '../discovery/fs-utils.js';
import {
  DEFAULT_CAGE_MEMORY_MB,
  validateCageMemoryLimitMb,
} from '../harness/cage-controller.js';
import { startNextJsServer, type NextJsServerHandle } from '../harness/nextjs-server.js';
import type { AuthConfig } from '../types/auth.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../types/check.js';
import type { DiscoveredProject } from '../types/discovery.js';
import { redactAuthSecretsFromText, redactHeaderSummary } from './auth-config.js';
import { formatDiscoverySummary } from './format-discovery.js';
import { shouldFailCiGate } from './format-report.js';
import { CheckRegistry } from './registry.js';
import { runDiscoverySafely } from './run-discovery.js';
import { sanitizeForTerminal } from './terminal-text.js';

export interface AuditRunOptions {
  readonly targetDir: string;
  readonly url?: string;
  readonly server?: boolean;
  readonly browser?: boolean;
  readonly noCage?: boolean;
  readonly cageMemoryMb?: number;
  readonly forceBuild?: boolean;
  readonly port?: number;
  readonly ignoreRoutes?: readonly string[];
  readonly onlyChecks?: readonly string[];
  readonly allowRemoteLoad?: boolean;
  readonly auth?: AuthConfig;
  readonly signal?: AbortSignal;
  readonly onLog?: (message: string) => void;
  readonly onWarn?: (message: string) => void;
  readonly plugins?: readonly CheckPlugin[];
}

export interface AuditRunResult {
  readonly targetPath: string;
  readonly effectiveUrl?: string;
  readonly discovery: DiscoveredProject;
  readonly discoveryFailure?: string;
  readonly results: readonly CheckResult[];
  readonly cageTelemetry?: CageTelemetrySummary;
  readonly launchGatePassed: boolean;
  readonly cleanupFailed: boolean;
  readonly durationMs: number;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function createAuditAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'CrashTest audit aborted.',
  );
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function throwIfAuditAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) {
    throw createAuditAbortError(signal);
  }
}

/**
 * Validates that a target directory path contains no control/NUL characters, exists on disk,
 * and resolves to a directory rather than a regular file or missing path.
 */
export async function validateTargetDirectory(rawTargetDir: string): Promise<string> {
  if (hasControlChar(rawTargetDir)) {
    throw new Error('Target directory path cannot contain control or NUL characters.');
  }

  const trimmed = rawTargetDir.trim();
  if (trimmed === '') {
    throw new Error('Target directory path cannot be empty.');
  }

  const resolvedPath = resolve(trimmed);
  let stats;
  try {
    stats = await stat(resolvedPath);
  } catch (statError: unknown) {
    const safePath = redactAuthSecretsFromText(redactSecretsInText(resolvedPath));
    if (isFsMissingError(statError)) {
      throw new Error(`Target directory "${safePath}" does not exist.`, { cause: statError });
    }
    const code = getFsErrorCode(statError) ?? 'STAT_ERROR';
    throw new Error(
      `Unable to access target directory "${safePath}" (${sanitizeForTerminal(code)}).`,
      { cause: statError },
    );
  }

  if (!stats.isDirectory()) {
    const safePath = redactAuthSecretsFromText(redactSecretsInText(resolvedPath));
    throw new Error(`Target path "${safePath}" is not a directory.`);
  }

  return resolvedPath;
}

/**
 * Parses comma-separated and/or repeated `--only` check ID values into deduplicated IDs.
 */
export function parseOnlyCheckIds(rawValues: readonly string[]): readonly string[] {
  if (rawValues.length === 0) {
    return [];
  }

  const parsed: string[] = [];
  const seen = new Set<string>();
  for (const rawValue of rawValues) {
    if (hasControlChar(rawValue)) {
      throw new Error('--only check IDs cannot contain control characters.');
    }
    for (const part of rawValue.split(',')) {
      const trimmed = part.trim();
      if (trimmed !== '' && !seen.has(trimmed)) {
        seen.add(trimmed);
        parsed.push(trimmed);
      }
    }
  }

  if (parsed.length === 0) {
    throw new Error(
      '--only requires at least one non-empty check ID. Run "crashtest list" to see available checks.',
    );
  }

  return parsed;
}

/**
 * Filters registered plugins to only the requested check IDs while preserving execution order.
 */
export function selectCheckPlugins(
  allPlugins: readonly CheckPlugin[],
  onlyCheckIds?: readonly string[],
): readonly CheckPlugin[] {
  if (onlyCheckIds === undefined || onlyCheckIds.length === 0) {
    return allPlugins;
  }

  const knownIds = new Set(allPlugins.map((plugin) => plugin.id));
  const unknownIds = onlyCheckIds.filter((id) => !knownIds.has(id));
  if (unknownIds.length > 0) {
    throw new Error(
      `Unknown check ID(s): ${unknownIds.map((id) => sanitizeForTerminal(id)).join(', ')}. Run "crashtest list" to see available check IDs.`,
    );
  }

  const requested = new Set(onlyCheckIds);
  return allPlugins.filter((plugin) => requested.has(plugin.id));
}

function scrubMultilineText(text: string, auth?: AuthConfig): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => redactAuthSecretsFromText(redactSecretsInText(line), auth))
    .join('\n');
}

function scrubSingleLineText(text: string, auth?: AuthConfig): string {
  return redactAuthSecretsFromText(redactSecretsInText(text.replace(/[\r\n]+/g, ' ')), auth);
}

/**
 * Scrubs secret signatures, configured auth credentials, URL query secrets, and terminal control
 * sequences from a CheckResult before reporting or serializing.
 */
export function scrubCheckResult(result: CheckResult, auth?: AuthConfig): CheckResult {
  return {
    ...result,
    id: sanitizeForTerminal(result.id),
    summary: scrubSingleLineText(result.summary, auth),
    evidence: scrubMultilineText(result.evidence, auth),
    ...(result.affectedTarget !== undefined
      ? { affectedTarget: scrubSingleLineText(result.affectedTarget, auth) }
      : {}),
    ...(result.fixHint !== undefined
      ? { fixHint: scrubMultilineText(result.fixHint, auth) }
      : {}),
  };
}

function formatAuthContextBanner(auth: AuthConfig): string {
  const parts: string[] = [];
  if (auth.userA !== undefined) {
    const ownedCount = auth.userA.ownedRoutes?.length ?? 0;
    parts.push(
      `userA headers=[${redactHeaderSummary(auth.userA.headers)}] ownedRoutes=${String(ownedCount)}`,
    );
  }
  if (auth.userB !== undefined) {
    parts.push(`userB headers=[${redactHeaderSummary(auth.userB.headers)}]`);
  }
  return `Auth Context:     ${parts.join(' | ')}\n\n`;
}

/**
 * Executes the complete CrashTest audit lifecycle (discovery -> server harness -> browser session -> checks -> cleanup).
 */
export async function runAudit(options: AuditRunOptions): Promise<AuditRunResult> {
  const startedAt = performance.now();
  const signal = options.signal;

  throwIfAuditAborted(signal);

  if (options.url !== undefined) {
    parseHttpBaseUrl(options.url.trim());
  }

  const cageEnabled = options.noCage !== true;
  const cageMemoryLimitMb =
    options.cageMemoryMb !== undefined
      ? validateCageMemoryLimitMb(options.cageMemoryMb)
      : DEFAULT_CAGE_MEMORY_MB;

  const normalizedIgnoreRoutes =
    options.ignoreRoutes !== undefined ? parseIgnoreRoutesOption(options.ignoreRoutes) : [];

  const allPlugins = options.plugins ?? DEFAULT_CHECK_PLUGINS;
  const selectedPlugins = selectCheckPlugins(allPlugins, options.onlyChecks);
  const registry = new CheckRegistry();
  for (const plugin of selectedPlugins) {
    registry.register(plugin);
  }

  const log = options.onLog;
  const warn =
    options.onWarn ??
    ((message: string): void => {
      process.stderr.write(message);
    });

  const targetPath = await validateTargetDirectory(options.targetDir);

  throwIfAuditAborted(signal);

  const { discovery, failure: rawDiscoveryFailure } = await runDiscoverySafely(targetPath);
  const discoveryFailure =
    rawDiscoveryFailure !== undefined
      ? redactAuthSecretsFromText(redactSecretsInText(rawDiscoveryFailure), options.auth)
      : undefined;
  if (discoveryFailure !== undefined) {
    warn(`${discoveryFailure}\n`);
  }

  throwIfAuditAborted(signal);

  const discoveredRoutes = Array.from(
    new Set([
      ...discovery.pageRoutes.map((route) => route.urlPath),
      ...discovery.apiRoutes.map((route) => route.urlPath),
    ]),
  );

  log?.(`${formatDiscoverySummary(discovery)}\n\n`);
  if (options.auth !== undefined) {
    log?.(formatAuthContextBanner(options.auth));
  }

  const startLocalServer =
    discovery.isNextJs && options.server !== false && options.url === undefined;
  const browserEnabled = options.browser !== false;
  const needsBrowserSession =
    browserEnabled && selectedPlugins.some((plugin) => plugin.category === 'browser');

  let serverHandle: NextJsServerHandle | undefined;
  let browserSession: BrowserSession | undefined;
  let cleanupFailed = false;
  let effectiveUrl: string | undefined = options.url?.trim();
  let scrubbedResults: CheckResult[];

  // If aborted mid-audit (e.g., MCP client disconnect/cancel), proactively begin shutting down
  // Chromium and the local Next.js server immediately so cleanup beats client SIGKILL deadlines.
  let abortBrowserClose: Promise<void> | undefined;
  let abortServerStop: Promise<void> | undefined;
  const onAbort = (): void => {
    if (browserSession !== undefined && abortBrowserClose === undefined) {
      abortBrowserClose = browserSession.close();
      // Attach rejection observer so proactive teardown never triggers unhandledRejection before finally awaits it.
      void abortBrowserClose.catch(() => undefined);
    }
    if (serverHandle !== undefined && abortServerStop === undefined) {
      abortServerStop = serverHandle.stop({ gracePeriodMs: 1_000, forceKillWaitMs: 500 });
      void abortServerStop.catch(() => undefined);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (startLocalServer) {
      throwIfAuditAborted(signal);
      log?.('Starting local Next.js production server...\n');
      serverHandle = await startNextJsServer({
        rootDir: targetPath,
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
        ...(signal !== undefined ? { signal } : {}),
        cage: {
          enabled: cageEnabled,
          memoryLimitMb: cageMemoryLimitMb,
        },
      });
      effectiveUrl = serverHandle.url;
      log?.(`Local Server:     ${sanitizeForTerminal(serverHandle.url)}\n`);
      if (serverHandle.cage !== undefined) {
        log?.(`Production Cage:  enabled (${String(serverHandle.cage.memoryLimitMb)} MB heap cap)\n\n`);
      } else {
        log?.('Production Cage:  disabled (--no-cage)\n\n');
      }
    } else if (discovery.isNextJs && options.server === false) {
      log?.('Local Server:     skipped (--no-server)\n\n');
    }

    if (!browserEnabled) {
      log?.('Browser Checks:   skipped (--no-browser)\n\n');
    }

    throwIfAuditAborted(signal);

    if (needsBrowserSession && effectiveUrl !== undefined) {
      browserSession = createBrowserSession();
    }

    const ctx: CheckContext = {
      targetPath,
      ...(effectiveUrl !== undefined ? { localUrl: effectiveUrl } : {}),
      ...(serverHandle !== undefined ? { serverLogs: serverHandle.logs } : {}),
      ...(serverHandle?.cage !== undefined
        ? {
            cage: serverHandle.cage,
            cageMemoryLimitMb: serverHandle.cage.memoryLimitMb,
          }
        : {}),
      ...(normalizedIgnoreRoutes.length > 0 ? { ignoredRoutes: normalizedIgnoreRoutes } : {}),
      ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
      ...(!browserEnabled ? { skipBrowser: true } : {}),
      ...(browserSession !== undefined ? { browserSession } : {}),
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      ...(signal !== undefined ? { signal } : {}),
      discoveredRoutes,
      discovery,
    };

    const rawResults = await registry.runAll(ctx, signal);
    throwIfAuditAborted(signal);
    scrubbedResults = rawResults.map((result) => scrubCheckResult(result, options.auth));
  } finally {
    signal?.removeEventListener('abort', onAbort);

    if (browserSession !== undefined) {
      try {
        await (abortBrowserClose ?? browserSession.close());
      } catch (browserError: unknown) {
        const detail = browserError instanceof Error ? browserError.message : String(browserError);
        const safeDetail = redactAuthSecretsFromText(redactSecretsInText(detail), options.auth);
        warn(`Warning: failed to stop Chromium cleanly: ${safeDetail}\n`);
        cleanupFailed = true;
      }
    }
    if (serverHandle !== undefined) {
      try {
        await (
          abortServerStop ??
          serverHandle.stop(
            isSignalAborted(signal) ? { gracePeriodMs: 1_000, forceKillWaitMs: 500 } : undefined,
          )
        );
        log?.('Local Next.js server stopped.\n');
      } catch (stopError: unknown) {
        const detail = stopError instanceof Error ? stopError.message : String(stopError);
        const safeDetail = redactAuthSecretsFromText(redactSecretsInText(detail), options.auth);
        warn(`Warning: failed to stop local Next.js server cleanly: ${safeDetail}\n`);
        cleanupFailed = true;
      }
    }
  }

  const cageTelemetry = serverHandle?.cage?.getSummary();

  return {
    targetPath,
    ...(effectiveUrl !== undefined ? { effectiveUrl } : {}),
    discovery,
    ...(discoveryFailure !== undefined ? { discoveryFailure } : {}),
    results: scrubbedResults,
    ...(cageTelemetry !== undefined ? { cageTelemetry } : {}),
    launchGatePassed: !shouldFailCiGate(scrubbedResults),
    cleanupFailed,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}
