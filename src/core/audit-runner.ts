import { readdir, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  BrowserLaunchError,
  createBrowserSession,
  type BrowserSession,
} from '../checks/browser/launcher.js';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { parseHttpBaseUrl } from '../checks/http-probe.js';
import { DEFAULT_CHECK_PLUGINS } from '../checks/index.js';
import { parseIgnoreRoutesOption } from '../checks/route-filter.js';
import { getFsErrorCode, isFsMissingError } from '../discovery/fs-utils.js';
import { DEFAULT_CAGE_MEMORY_MB, validateCageMemoryLimitMb } from '../harness/cage-controller.js';
import { startNextJsServer, type NextJsServerHandle } from '../harness/nextjs-server.js';
import { crawlSite } from '../harness/crawl.js';
import { crawlRenderedLinks } from '../harness/rendered-crawl.js';
import type { ProjectServerHandle } from '../harness/project-server.js';
import { startFakeAi, type FakeAiHandle } from '../services/fake-ai.js';
import type { ServiceHarness } from '../services/service-harness.js';
import type { AuthConfig } from '../types/auth.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../types/check.js';
import type { DiscoveredProject } from '../types/discovery.js';
import { isSignalAborted, throwIfAborted } from './abort.js';
import { redactAuthSecretsFromText, redactHeaderSummary } from './auth-config.js';
import { formatDiscoveryOneLiner, formatDiscoverySummary } from './format-discovery.js';
import { shouldFailCiGate } from './format-report.js';
import type { AuditProgressEvent, AuditProgressListener } from './progress-events.js';
import { loadProjectRules } from '../rules/project-rules.js';
import { applyRunMode, DEFAULT_RUN_MODE, type RunMode } from './run-modes.js';
import { loadProjectConfig } from './project-config.js';
import { CheckRegistry } from './registry.js';
import { runDiscoverySafely } from './run-discovery.js';
import { startGenericServer } from './start-generic-server.js';
import { sanitizeForTerminal } from './terminal-text.js';
import { hasControlChar } from './text-guards.js';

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
  /** quick, standard (default) or crazy. See run-modes.ts. */
  readonly mode?: RunMode;
  /** Lets checks send package names and versions to osv.dev. Off by default. */
  readonly allowOnlineLookups?: boolean;
  readonly auth?: AuthConfig;
  readonly signal?: AbortSignal;
  readonly onLog?: (message: string) => void;
  /** Structured progress for live screens. Carried results are already scrubbed of secrets. */
  readonly onEvent?: AuditProgressListener;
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

const AUDIT_ABORT_MESSAGE = 'CrashBuddy audit aborted.';

function throwIfAuditAborted(signal: AbortSignal | undefined): void {
  throwIfAborted(signal, AUDIT_ABORT_MESSAGE);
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
      throw new Error(`Target directory "${safePath}" does not exist.`, {
        cause: statError,
      });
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

/** Stop looking after this many folder entries; a real project has a file well before that. */
const MAX_EMPTY_CHECK_ENTRIES = 5_000;

/**
 * True when the folder (or any folder inside it) holds at least one file. An empty folder would
 * otherwise skip nearly every check and still score 100/100, which would mislead the user.
 */
export async function folderHasAnyFile(rootDir: string): Promise<boolean> {
  const pending = [rootDir];
  let seen = 0;
  while (seen < MAX_EMPTY_CHECK_ENTRIES) {
    const dir = pending.pop();
    if (dir === undefined) {
      return false;
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // A folder we cannot read is not proof the project is empty; let discovery report it.
      return true;
    }
    for (const entry of entries) {
      seen += 1;
      if (!entry.isDirectory()) {
        return true;
      }
      pending.push(join(dir, entry.name));
    }
  }
  // Thousands of nested empty folders: too odd to call empty, let the audit run.
  return true;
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
      '--only requires at least one non-empty check ID. Run "crashbuddy list" to see available checks.',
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
      `Unknown check ID(s): ${unknownIds.map((id) => sanitizeForTerminal(id)).join(', ')}. Run "crashbuddy list" to see available check IDs.`,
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
    ...(result.locations !== undefined
      ? {
          locations: result.locations.map((location) => ({
            ...location,
            file: scrubSingleLineText(location.file, auth),
          })),
        }
      : {}),
    ...(result.fixHint !== undefined ? { fixHint: scrubMultilineText(result.fixHint, auth) } : {}),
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
 * True when crashbuddy.json sets `"realAiCalls": true`. A broken file counts as false here: the
 * server start reports it, and a run must never fall back to paid calls because of a typo.
 */
async function allowsRealAiCalls(targetPath: string): Promise<boolean> {
  try {
    const { config } = await loadProjectConfig(targetPath);
    return config.realAiCalls === true;
  } catch {
    // Reported by the server start that reads the same file.
    return false;
  }
}

/**
 * Executes the complete CrashBuddy audit lifecycle (discovery -> server harness -> browser session -> checks -> cleanup).
 */
export async function runAudit(options: AuditRunOptions): Promise<AuditRunResult> {
  const startedAt = performance.now();
  const signal = options.signal;

  throwIfAuditAborted(signal);

  if (options.url !== undefined) {
    parseHttpBaseUrl(options.url.trim());
  }

  const mode = options.mode ?? DEFAULT_RUN_MODE;
  // Asking for checks by id wins over quick mode, so a quick run can still re-check one slow check.
  const quickLimited = mode === 'quick' && (options.onlyChecks ?? []).length === 0;
  const cageEnabled = options.noCage !== true && !quickLimited;
  const cageMemoryLimitMb =
    options.cageMemoryMb !== undefined
      ? validateCageMemoryLimitMb(options.cageMemoryMb)
      : DEFAULT_CAGE_MEMORY_MB;

  const normalizedIgnoreRoutes =
    options.ignoreRoutes !== undefined ? parseIgnoreRoutesOption(options.ignoreRoutes) : [];

  const log = options.onLog;
  const warn =
    options.onWarn ??
    ((message: string): void => {
      process.stderr.write(message);
    });

  // A broken progress display must never break the audit: report it once and stop sending events.
  let eventsDisabled = false;
  const emit = (event: AuditProgressEvent): void => {
    if (options.onEvent === undefined || eventsDisabled) {
      return;
    }
    try {
      options.onEvent(event);
    } catch (listenerError: unknown) {
      eventsDisabled = true;
      const detail = listenerError instanceof Error ? listenerError.message : String(listenerError);
      const safeDetail = redactAuthSecretsFromText(redactSecretsInText(detail), options.auth);
      warn(`Warning: the live progress display failed and was turned off: ${safeDetail}\n`);
    }
  };

  const targetPath = await validateTargetDirectory(options.targetDir);
  // With --url the folder may legitimately be empty; tests that pass their own plugins opt out too.
  if (options.url === undefined && options.plugins === undefined && !(await folderHasAnyFile(targetPath))) {
    const safePath = redactAuthSecretsFromText(redactSecretsInText(targetPath));
    throw new Error(
      `The folder "${safePath}" has no files in it, so there is nothing to test. ` +
        'Point CrashBuddy at your project folder (the one with package.json, requirements.txt or index.html).',
    );
  }

  // A project can add its own checks in crashbuddy.rules.json. Tests that pass their own plugin
  // list get exactly that list.
  const projectRules =
    options.plugins === undefined ? await loadProjectRules(targetPath) : { plugins: [], warnings: [] };
  for (const problem of projectRules.warnings) {
    warn(`Warning: ${problem}\n`);
  }
  const allPlugins = options.plugins ?? [...DEFAULT_CHECK_PLUGINS, ...projectRules.plugins];
  const modePlugins = applyRunMode(allPlugins, quickLimited || mode !== 'quick' ? mode : 'standard');
  const selectedPlugins = selectCheckPlugins(modePlugins, options.onlyChecks);
  const registry = new CheckRegistry();
  for (const plugin of selectedPlugins) {
    registry.register(plugin);
  }

  throwIfAuditAborted(signal);

  emit({ type: 'stage', stage: 'discovery', status: 'start' });
  const { discovery, failure: rawDiscoveryFailure } = await runDiscoverySafely(targetPath);
  const discoveryFailure =
    rawDiscoveryFailure !== undefined
      ? redactAuthSecretsFromText(redactSecretsInText(rawDiscoveryFailure), options.auth)
      : undefined;
  if (discoveryFailure !== undefined) {
    warn(`${discoveryFailure}\n`);
    emit({
      type: 'stage',
      stage: 'discovery',
      status: 'failed',
      detail: 'could not read the project',
    });
  } else {
    emit({
      type: 'stage',
      stage: 'discovery',
      status: 'done',
      detail: sanitizeForTerminal(formatDiscoveryOneLiner(discovery)),
    });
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
  const startOtherServer =
    !discovery.isNextJs && options.server !== false && options.url === undefined;
  const browserEnabled = options.browser !== false && !quickLimited;
  const needsBrowserSession =
    browserEnabled && selectedPlugins.some((plugin) => plugin.category === 'browser');

  let serverHandle: NextJsServerHandle | undefined;
  let projectServer: ProjectServerHandle | undefined;
  let serviceHarness: ServiceHarness | undefined;
  let browserSession: BrowserSession | undefined;
  // Paid AI APIs are answered by a local stand-in, so testing the app never costs money.
  let fakeAi: FakeAiHandle | undefined;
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
    const runningServer = serverHandle ?? projectServer;
    if (runningServer !== undefined && abortServerStop === undefined) {
      abortServerStop = runningServer.stop({
        gracePeriodMs: 1_000,
        forceKillWaitMs: 500,
      });
      void abortServerStop.catch(() => undefined);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (startLocalServer || startOtherServer) {
      if (await allowsRealAiCalls(targetPath)) {
        log?.('AI APIs:          real calls allowed by crashbuddy.json (they cost money)\n');
      } else {
        fakeAi = await startFakeAi();
      }
    }
    const extraEnv = fakeAi !== undefined ? { extraEnv: fakeAi.env } : {};

    if (startLocalServer) {
      throwIfAuditAborted(signal);
      log?.('Starting local Next.js production server...\n');
      emit({ type: 'stage', stage: 'server', status: 'start' });
      serverHandle = await startNextJsServer({
        rootDir: targetPath,
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
        ...extraEnv,
        ...(signal !== undefined ? { signal } : {}),
        cage: {
          enabled: cageEnabled,
          memoryLimitMb: cageMemoryLimitMb,
        },
      }).catch((startError: unknown) => {
        emit({ type: 'stage', stage: 'server', status: 'failed' });
        throw startError;
      });
      effectiveUrl = serverHandle.url;
      emit({
        type: 'stage',
        stage: 'server',
        status: 'done',
        detail: sanitizeForTerminal(serverHandle.url),
      });
      log?.(`Local Server:     ${sanitizeForTerminal(serverHandle.url)}\n`);
      if (serverHandle.cage !== undefined) {
        log?.(
          `Production Cage:  enabled (${String(serverHandle.cage.memoryLimitMb)} MB heap cap)\n\n`,
        );
      } else {
        log?.('Production Cage:  disabled (--no-cage)\n\n');
      }
    } else if (startOtherServer) {
      throwIfAuditAborted(signal);
      emit({ type: 'stage', stage: 'server', status: 'start' });
      let outcome;
      try {
        outcome = await startGenericServer({
          targetPath,
          discovery,
          ...extraEnv,
          ...(options.port !== undefined ? { port: options.port } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      } catch (startError: unknown) {
        emit({ type: 'stage', stage: 'server', status: 'failed' });
        throw startError;
      }
      const scrubWarning = (text: string): string =>
        redactAuthSecretsFromText(redactSecretsInText(text), options.auth);
      if (outcome.kind === 'started') {
        for (const note of outcome.warnings) {
          warn(`${scrubWarning(note)}\n`);
        }
        projectServer = outcome.handle;
        serviceHarness = outcome.services;
        effectiveUrl = projectServer.url;
        emit({
          type: 'stage',
          stage: 'server',
          status: 'done',
          detail: sanitizeForTerminal(projectServer.url),
        });
        log?.(
          `Local Server:     ${sanitizeForTerminal(projectServer.url)} (${sanitizeForTerminal(projectServer.label)})\n\n`,
        );
      } else if (outcome.kind === 'nothing-to-start') {
        emit({
          type: 'stage',
          stage: 'server',
          status: 'skipped',
          detail: 'no known web stack',
        });
      } else {
        for (const note of outcome.warnings) {
          warn(`${scrubWarning(note)}\n`);
        }
        warn(
          `Warning: CrashBuddy could not start your app, so only the file checks will run.\n${scrubWarning(outcome.reason)}\n`,
        );
        emit({ type: 'stage', stage: 'server', status: 'failed', detail: 'could not start' });
      }
    } else if (discovery.isNextJs && options.server === false) {
      log?.('Local Server:     skipped (--no-server)\n\n');
      emit({
        type: 'stage',
        stage: 'server',
        status: 'skipped',
        detail: '--no-server',
      });
    } else if (options.url !== undefined) {
      emit({
        type: 'stage',
        stage: 'server',
        status: 'skipped',
        // Never echo the URL itself: it may carry a token in its query string or fragment.
        detail: 'using --url',
      });
    } else {
      emit({
        type: 'stage',
        stage: 'server',
        status: 'skipped',
        detail: '--no-server',
      });
    }

    if (!browserEnabled) {
      log?.('Browser Checks:   skipped (--no-browser)\n\n');
    }

    throwIfAuditAborted(signal);

    // Start Chromium before any check runs: when it is missing, every browser check is skipped
    // with one clear message instead of each one failing as a crash the app did not cause.
    let browserUnavailable: string | undefined;
    if (needsBrowserSession && effectiveUrl !== undefined) {
      const session = createBrowserSession(options.auth);
      browserSession = session;
      try {
        await session.start(signal);
      } catch (launchError: unknown) {
        throwIfAuditAborted(signal);
        if (!(launchError instanceof BrowserLaunchError)) {
          throw launchError;
        }
        browserSession = undefined;
        await session.close();
        browserUnavailable = sanitizeForTerminal(
          redactAuthSecretsFromText(redactSecretsInText(launchError.reason), options.auth),
        );
        warn(`Browser checks skipped: ${browserUnavailable}\n\n`);
        log?.('Browser Checks:   skipped (Chromium could not start)\n\n');
      }
    }

    // Where the routes cannot be read from the code, follow the running site's own links so the
    // attack and browser checks still have pages to test.
    let checkRoutes = discoveredRoutes;
    const crawlsRoutes =
      projectServer !== undefined || (!discovery.isNextJs && options.url !== undefined);
    if (crawlsRoutes && effectiveUrl !== undefined) {
      const crawled = await crawlSite({
        baseUrl: effectiveUrl,
        ...(normalizedIgnoreRoutes.length > 0 ? { ignoredRoutes: normalizedIgnoreRoutes } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      checkRoutes = Array.from(new Set([...discoveredRoutes, ...crawled]));
      throwIfAuditAborted(signal);

      // React, Vue and Svelte apps draw their links with JavaScript, so the raw HTML above shows
      // only `/`. Read the links the app actually shows in the browser the checks will use anyway.
      if (browserSession !== undefined) {
        const session = browserSession;
        const rendered = await crawlRenderedLinks({
          baseUrl: effectiveUrl,
          openPage: (use) => session.withPage(use, undefined, signal),
          ...(normalizedIgnoreRoutes.length > 0 ? { ignoredRoutes: normalizedIgnoreRoutes } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
        checkRoutes = Array.from(new Set([...checkRoutes, ...rendered]));
        throwIfAuditAborted(signal);
      }
    }

    const ctx: CheckContext = {
      targetPath,
      ...(effectiveUrl !== undefined ? { localUrl: effectiveUrl } : {}),
      ...(serverHandle !== undefined || projectServer !== undefined
        ? { serverLogs: (serverHandle ?? projectServer)?.logs }
        : {}),
      ...(serverHandle?.cage !== undefined
        ? {
            cage: serverHandle.cage,
            cageMemoryLimitMb: serverHandle.cage.memoryLimitMb,
          }
        : {}),
      ...(normalizedIgnoreRoutes.length > 0 ? { ignoredRoutes: normalizedIgnoreRoutes } : {}),
      ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
      ...(options.allowOnlineLookups === true ? { allowOnlineLookups: true } : {}),
      ...(!browserEnabled ? { skipBrowser: true } : {}),
      ...(browserUnavailable !== undefined ? { browserUnavailable } : {}),
      ...(browserSession !== undefined ? { browserSession } : {}),
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      ...(serviceHarness !== undefined ? { services: serviceHarness } : {}),
      ...(projectServer?.restart !== undefined ? { restartApp: projectServer.restart } : {}),
      ...(signal !== undefined ? { signal } : {}),
      discoveredRoutes: checkRoutes,
      discovery,
    };

    emit({ type: 'stage', stage: 'checks', status: 'start' });
    let rawResults: CheckResult[];
    try {
      const askedForSpecificChecks =
        options.onlyChecks !== undefined && options.onlyChecks.length > 0;
      rawResults = await registry.runAll(
        ctx,
        signal,
        {
          onCheckStart: (plugin, index, total) => {
            emit({
              type: 'check-start',
              id: sanitizeForTerminal(plugin.id),
              name: sanitizeForTerminal(plugin.name),
              index,
              total,
            });
          },
          onCheckDone: (_plugin, result, index, total) => {
            emit({
              type: 'check-done',
              result: scrubCheckResult(result, options.auth),
              index,
              total,
            });
          },
        },
        { runNotApplicable: askedForSpecificChecks },
      );
      throwIfAuditAborted(signal);
    } catch (runError: unknown) {
      // A cancelled or crashed run must still close the stage on screen before the error moves on.
      emit({ type: 'stage', stage: 'checks', status: 'failed' });
      throw runError;
    }
    scrubbedResults = rawResults.map((result) => scrubCheckResult(result, options.auth));
    emit({ type: 'stage', stage: 'checks', status: 'done' });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    emit({ type: 'stage', stage: 'cleanup', status: 'start' });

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
    const serverToStop = serverHandle ?? projectServer;
    if (serverToStop !== undefined) {
      const serverName = serverHandle !== undefined ? 'Next.js server' : 'app';
      try {
        await (abortServerStop ??
          serverToStop.stop(
            isSignalAborted(signal) ? { gracePeriodMs: 1_000, forceKillWaitMs: 500 } : undefined,
          ));
        log?.(`Local ${serverName} stopped.\n`);
      } catch (stopError: unknown) {
        const detail = stopError instanceof Error ? stopError.message : String(stopError);
        const safeDetail = redactAuthSecretsFromText(redactSecretsInText(detail), options.auth);
        warn(`Warning: failed to stop local ${serverName} cleanly: ${safeDetail}\n`);
        cleanupFailed = true;
      }
    }
    if (fakeAi !== undefined) {
      const calls = fakeAi.requestCount();
      await fakeAi.stop();
      if (calls > 0) {
        log?.(
          `AI stand-in answered ${String(calls)} AI API call(s), so no real (paid) AI was called.\n`,
        );
      }
    }
    if (serviceHarness !== undefined) {
      try {
        await serviceHarness.stop();
      } catch (stopError: unknown) {
        const detail = stopError instanceof Error ? stopError.message : String(stopError);
        const safeDetail = redactAuthSecretsFromText(redactSecretsInText(detail), options.auth);
        warn(`Warning: failed to stop the stand-in services cleanly: ${safeDetail}\n`);
        cleanupFailed = true;
      }
    }
    // Inside finally so a cancelled or crashed run still closes the cleanup stage on screen.
    emit({
      type: 'stage',
      stage: 'cleanup',
      status: cleanupFailed ? 'failed' : 'done',
    });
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
