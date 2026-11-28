import { resolve } from 'node:path';
import { createBrowserSession, type BrowserSession } from '../checks/browser/launcher.js';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { parseHttpBaseUrl } from '../checks/http-probe.js';
import { DEFAULT_CHECK_PLUGINS } from '../checks/index.js';
import { startNextJsServer, type NextJsServerHandle } from '../harness/nextjs-server.js';
import type { AuthConfig } from '../types/auth.js';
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
  readonly forceBuild?: boolean;
  readonly port?: number;
  readonly ignoreRoutes?: readonly string[];
  readonly onlyChecks?: readonly string[];
  readonly allowRemoteLoad?: boolean;
  readonly auth?: AuthConfig;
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
  readonly launchGatePassed: boolean;
  readonly cleanupFailed: boolean;
  readonly durationMs: number;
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
    .split('\n')
    .map((line) => redactAuthSecretsFromText(redactSecretsInText(line), auth))
    .join('\n');
}

/**
 * Scrubs secret signatures, configured auth credentials, URL query secrets, and terminal control
 * sequences from a CheckResult before reporting or serializing.
 */
export function scrubCheckResult(result: CheckResult, auth?: AuthConfig): CheckResult {
  return {
    ...result,
    id: sanitizeForTerminal(result.id),
    summary: redactAuthSecretsFromText(redactSecretsInText(result.summary), auth),
    evidence: scrubMultilineText(result.evidence, auth),
    ...(result.affectedTarget !== undefined
      ? { affectedTarget: redactAuthSecretsFromText(redactSecretsInText(result.affectedTarget), auth) }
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

  if (options.url !== undefined) {
    parseHttpBaseUrl(options.url.trim());
  }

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

  const targetPath = resolve(options.targetDir);
  const { discovery, failure: discoveryFailure } = await runDiscoverySafely(targetPath);
  if (discoveryFailure !== undefined) {
    warn(`${sanitizeForTerminal(discoveryFailure)}\n`);
  }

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

  try {
    if (startLocalServer) {
      log?.('Starting local Next.js production server...\n');
      serverHandle = await startNextJsServer({
        rootDir: targetPath,
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
      });
      effectiveUrl = serverHandle.url;
      log?.(`Local Server: ${sanitizeForTerminal(serverHandle.url)}\n\n`);
    } else if (discovery.isNextJs && options.server === false) {
      log?.('Local Server: skipped (--no-server)\n\n');
    }

    if (!browserEnabled) {
      log?.('Browser Checks: skipped (--no-browser)\n\n');
    }

    if (needsBrowserSession && effectiveUrl !== undefined) {
      browserSession = createBrowserSession();
    }

    const ctx: CheckContext = {
      targetPath,
      ...(effectiveUrl !== undefined ? { localUrl: effectiveUrl } : {}),
      ...(serverHandle !== undefined ? { serverLogs: serverHandle.logs } : {}),
      ...(options.ignoreRoutes !== undefined && options.ignoreRoutes.length > 0
        ? { ignoredRoutes: options.ignoreRoutes }
        : {}),
      ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
      ...(!browserEnabled ? { skipBrowser: true } : {}),
      ...(browserSession !== undefined ? { browserSession } : {}),
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      discoveredRoutes,
      discovery,
    };

    const rawResults = await registry.runAll(ctx);
    scrubbedResults = rawResults.map((result) => scrubCheckResult(result, options.auth));
  } finally {
    if (browserSession !== undefined) {
      try {
        await browserSession.close();
      } catch (browserError: unknown) {
        const detail = browserError instanceof Error ? browserError.message : String(browserError);
        warn(`Warning: failed to stop Chromium cleanly: ${sanitizeForTerminal(detail)}\n`);
        cleanupFailed = true;
      }
    }
    if (serverHandle !== undefined) {
      try {
        await serverHandle.stop();
        log?.('Local Next.js server stopped.\n');
      } catch (stopError: unknown) {
        const detail = stopError instanceof Error ? stopError.message : String(stopError);
        warn(`Warning: failed to stop local Next.js server cleanly: ${sanitizeForTerminal(detail)}\n`);
        cleanupFailed = true;
      }
    }
  }

  return {
    targetPath,
    ...(effectiveUrl !== undefined ? { effectiveUrl } : {}),
    discovery,
    ...(discoveryFailure !== undefined ? { discoveryFailure } : {}),
    results: scrubbedResults,
    launchGatePassed: !shouldFailCiGate(scrubbedResults),
    cleanupFailed,
    durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
  };
}
