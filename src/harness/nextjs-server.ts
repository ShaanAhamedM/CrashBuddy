import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeScrubbedWarning } from '../core/warnings.js';
import {
  CageController,
  DEFAULT_CAGE_MEMORY_MB,
  validateCageMemoryLimitMb,
} from './cage-controller.js';
import { ServerLogSpy } from './log-spy.js';
import { ensureNextProductionBuild, resolveNextCommand, type NextCommand } from './next-build.js';
import { assertPortAvailable, findFreePort, validatePort } from './port.js';
import {
  spawnManagedProcess,
  waitWithTimeout,
  type ManagedProcess,
  type StopProcessOptions,
} from './process-tree.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 150;
const HEALTH_REQUEST_TIMEOUT_MS = 1_500;
const MAX_EPHEMERAL_PORT_ATTEMPTS = 3;
const ADDR_IN_USE_RE = /\bEADDRINUSE\b|address already in use/i;

export interface CageServerOptions {
  readonly enabled?: boolean;
  readonly memoryLimitMb?: number;
}

export interface NextJsServerOptions {
  readonly rootDir: string;
  readonly port?: number;
  readonly forceBuild?: boolean;
  readonly startupTimeoutMs?: number;
  readonly buildTimeoutMs?: number;
  readonly maxLogLines?: number;
  readonly signal?: AbortSignal;
  readonly cage?: CageServerOptions;
  /** Extra variables for `next build` and `next start`, such as the AI stand-in's address. */
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface NextJsServerHandle {
  readonly url: string;
  readonly port: number;
  readonly logs: ServerLogSpy;
  readonly cage?: CageController;
  stop(options?: StopProcessOptions): Promise<void>;
}

function resolveCageAgentPath(): string {
  const candidates = [
    join(import.meta.dirname, 'cage-agent.mjs'),
    resolve(import.meta.dirname, '..', '..', 'dist', 'cage-agent.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `CrashBuddy Production Cage preload agent not found (${candidates[1]}). Run "npm run build" to generate dist/cage-agent.mjs.`,
  );
}

function createServerAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'Next.js server startup aborted.',
  );
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function throwIfServerAborted(signal: AbortSignal | undefined): void {
  if (signal !== undefined && signal.aborted) {
    throw createServerAbortError(signal);
  }
}

function formatRecentStderr(logs: ServerLogSpy, limit: number = 15): string {
  const stderr = logs.getStderr().slice(-limit);
  if (stderr.length === 0) {
    return '(no stderr output captured)';
  }
  return stderr.map((entry) => entry.line).join('\n');
}

function stderrIndicatesPortInUse(logs: ServerLogSpy): boolean {
  return logs.getStderr().some((entry) => ADDR_IN_USE_RE.test(entry.line));
}

/**
 * Performs a single non-keep-alive HTTP readiness probe that aborts immediately if
 * the timeout expires or the server process exits, leaving zero pooled sockets or
 * active timers behind.
 */
async function probeHttpReady(options: {
  readonly host: string;
  readonly port: number;
  readonly path: string;
  readonly timeoutMs: number;
  readonly exitSignal: AbortSignal;
}): Promise<void> {
  if (options.exitSignal.aborted) {
    throw new Error('Server exited before readiness probe started.');
  }

  return new Promise<void>((resolveProbe, rejectProbe) => {
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.exitSignal.removeEventListener('abort', onExitAbort);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      req.destroy();
      rejectProbe(error);
    };

    const onExitAbort = (): void => {
      fail(new Error('Server exited during readiness probe.'));
    };

    const req = httpRequest(
      {
        host: options.host,
        port: options.port,
        path: options.path,
        method: 'GET',
        agent: false,
        headers: {
          connection: 'close',
        },
      },
      (res) => {
        res.destroy();
        req.destroy();
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolveProbe();
      },
    );

    const timer = setTimeout(() => {
      fail(new Error(`Readiness probe timed out after ${Math.ceil(options.timeoutMs)}ms.`));
    }, Math.max(1, options.timeoutMs));
    timer.unref();

    req.once('error', (error: Error) => {
      fail(error);
    });

    options.exitSignal.addEventListener('abort', onExitAbort, { once: true });
    req.end();
  });
}

/**
 * Polls until the local server answers any HTTP request, the process exits, the caller aborts,
 * or the startup timeout passes. `label` names the app in error messages (default "Next.js") and
 * `readyPath` is the path polled (default "/").
 */
export async function waitForServerReady(options: {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly label?: string;
  readonly readyPath?: string;
  readonly startupTimeoutMs: number;
  readonly logs: ServerLogSpy;
  readonly managed: ManagedProcess;
  readonly signal?: AbortSignal;
}): Promise<void> {
  throwIfServerAborted(options.signal);

  const deadline = performance.now() + options.startupTimeoutMs;
  const exitAbort = new AbortController();
  if (options.managed.state.exited) {
    exitAbort.abort();
  } else {
    void options.managed.exitPromise.then(() => {
      exitAbort.abort();
    });
  }

  const onCallerAbort = (): void => {
    exitAbort.abort();
  };
  let abortPromise: Promise<void> | undefined;
  if (options.signal !== undefined) {
    const callerSignal = options.signal;
    abortPromise = new Promise<void>((resolveAbort) => {
      const handleAbort = (): void => {
        onCallerAbort();
        resolveAbort();
      };
      if (isSignalAborted(callerSignal)) {
        handleAbort();
      } else {
        callerSignal.addEventListener('abort', handleAbort, { once: true });
      }
    });
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  let lastError: unknown;

  try {
    while (performance.now() < deadline) {
      throwIfServerAborted(options.signal);
      if (options.managed.state.exited) {
        break;
      }

      const remainingBeforeProbe = deadline - performance.now();
      if (remainingBeforeProbe <= 0) {
        break;
      }

      try {
        await probeHttpReady({
          host: options.host,
          port: options.port,
          path: options.readyPath ?? '/',
          timeoutMs: Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingBeforeProbe),
          exitSignal: exitAbort.signal,
        });

        throwIfServerAborted(options.signal);
        if (options.managed.state.exited) {
          break;
        }
        return;
      } catch (pollError: unknown) {
        throwIfServerAborted(options.signal);
        lastError = pollError;
        if (options.managed.state.exited) {
          break;
        }

        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          break;
        }

        const sleepMs = Math.min(POLL_INTERVAL_MS, remaining);
        const sleepRace =
          abortPromise !== undefined
            ? Promise.race([options.managed.exitPromise, abortPromise])
            : options.managed.exitPromise;
        await waitWithTimeout(sleepRace, sleepMs);
      }
    }
  } finally {
    options.signal?.removeEventListener('abort', onCallerAbort);
  }

  throwIfServerAborted(options.signal);

  if (options.managed.state.exited) {
    const errorMsg =
      options.managed.state.error !== undefined
        ? ` error="${options.managed.state.error.message}"`
        : '';
    throw new Error(
      `${options.label ?? 'Next.js'} server exited early before becoming ready (code=${String(options.managed.state.code)}, signal=${String(options.managed.state.signal)}${errorMsg}).\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
    );
  }

  const reason =
    lastError instanceof Error ? ` (${lastError.message})` : lastError !== undefined ? ` (${String(lastError)})` : '';
  throw new Error(
    `Timed out after ${options.startupTimeoutMs}ms waiting for ${options.label ?? 'Next.js'} at ${options.url}${reason}.\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
    lastError !== undefined ? { cause: lastError } : undefined,
  );
}

function stripHeapLimitFromNodeOptions(rawNodeOptions: string | undefined): string | undefined {
  if (rawNodeOptions === undefined || rawNodeOptions.trim() === '') {
    return rawNodeOptions;
  }
  const cleaned = rawNodeOptions
    .replace(/(?:^|\s)--max-old-space-size(?:=\S+|\s+\S+)/g, '')
    .trim();
  return cleaned;
}

async function launchServerAttempt(options: {
  readonly rootDir: string;
  readonly nextCommand: NextCommand;
  readonly host: string;
  readonly port: number;
  readonly startupTimeoutMs: number;
  readonly maxLogLines?: number;
  readonly signal?: AbortSignal;
  readonly cageEnabled: boolean;
  readonly cageMemoryLimitMb: number;
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Promise<{ readonly handle: NextJsServerHandle } | { readonly retryablePortConflict: true; readonly error: Error }> {
  throwIfServerAborted(options.signal);

  const url = `http://${options.host}:${options.port}`;
  const logs = new ServerLogSpy(options.maxLogLines);
  const useNodePreloadCage = options.cageEnabled && options.nextCommand.command === process.execPath;

  let cageController: CageController | undefined;
  let spawnArgs: string[] = [
    ...options.nextCommand.baseArgs,
    'start',
    '-H',
    options.host,
    '-p',
    String(options.port),
  ];

  if (useNodePreloadCage) {
    const cageAgentPath = resolveCageAgentPath();
    cageController = await CageController.create({
      rootDir: options.rootDir,
      memoryLimitMb: options.cageMemoryLimitMb,
    });
    spawnArgs = [
      `--max-old-space-size=${String(options.cageMemoryLimitMb)}`,
      '--import',
      pathToFileURL(cageAgentPath).href,
      ...spawnArgs,
    ];
  }

  let managed: ManagedProcess;
  try {
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.extraEnv,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
      ...(cageController !== undefined ? cageController.getEnvVars() : {}),
    };
    if (cageController !== undefined) {
      const cleanedNodeOpts = stripHeapLimitFromNodeOptions(childEnv['NODE_OPTIONS']);
      if (cleanedNodeOpts === undefined || cleanedNodeOpts === '') {
        delete childEnv['NODE_OPTIONS'];
      } else {
        childEnv['NODE_OPTIONS'] = cleanedNodeOpts;
      }
    }

    managed = spawnManagedProcess(options.nextCommand.command, spawnArgs, {
      cwd: options.rootDir,
      env: childEnv,
      onStdout: (chunk) => {
        logs.push('stdout', chunk);
      },
      onStderr: (chunk) => {
        logs.push('stderr', chunk);
      },
      onWarning: (message) => {
        logs.push('stderr', `${message}\n`);
      },
    });
  } catch (spawnError: unknown) {
    if (cageController !== undefined) {
      await cageController.cleanup();
    }
    throw spawnError;
  }

  let stopPromise: Promise<void> | undefined;
  const stop = (stopOptions?: StopProcessOptions): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    stopPromise = managed.stop(stopOptions).finally(async () => {
      logs.flush();
      if (cageController !== undefined) {
        try {
          await cageController.cleanup();
        } catch (cleanupError: unknown) {
          // stop() must never reject, and must never hide the real startup error behind a cleanup error.
          const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
          writeScrubbedWarning(`Warning: failed cleaning up Cage temp dir after stopping the server: ${detail}`);
        }
      }
    });
    return stopPromise;
  };

  try {
    await waitForServerReady({
      host: options.host,
      port: options.port,
      url,
      startupTimeoutMs: options.startupTimeoutMs,
      logs,
      managed,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (error: unknown) {
    const aborted = isSignalAborted(options.signal);
    await stop(aborted ? { gracePeriodMs: 1_000, forceKillWaitMs: 500 } : undefined);
    const err = error instanceof Error ? error : new Error(String(error), { cause: error });
    if (!aborted && managed.state.exited && stderrIndicatesPortInUse(logs)) {
      return { retryablePortConflict: true, error: err };
    }
    throw err;
  }

  return {
    handle: {
      url,
      port: options.port,
      logs,
      ...(cageController !== undefined ? { cage: cageController } : {}),
      stop,
    },
  };
}

/**
 * Starts a target Next.js app in production mode on 127.0.0.1, builds it if needed,
 * captures runtime stdout/stderr logs in a ServerLogSpy, wraps execution inside the Serverless
 * Production Cage by default, and exposes an idempotent stop() handle.
 */
export async function startNextJsServer(
  options: NextJsServerOptions,
): Promise<NextJsServerHandle> {
  const resolvedRoot = resolve(options.rootDir);
  const host = '127.0.0.1';
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const cageEnabled = options.cage?.enabled !== false;
  const cageMemoryLimitMb = validateCageMemoryLimitMb(
    options.cage?.memoryLimitMb ?? DEFAULT_CAGE_MEMORY_MB,
  );

  if (!Number.isFinite(startupTimeoutMs) || startupTimeoutMs <= 0) {
    throw new RangeError(
      `startupTimeoutMs must be a positive finite number, received ${String(startupTimeoutMs)}.`,
    );
  }
  if (options.port !== undefined) {
    validatePort(options.port);
  }
  // Validate maxLogLines upfront before building so callers get immediate feedback.
  if (options.maxLogLines !== undefined) {
    new ServerLogSpy(options.maxLogLines);
  }

  throwIfServerAborted(options.signal);

  const nextCommand = await resolveNextCommand(resolvedRoot);

  // Use a dedicated log buffer for `next build` so build warnings/output never
  // contaminate runtime server crash indicators in `handle.logs`.
  const buildLogs = new ServerLogSpy();
  await ensureNextProductionBuild({
    rootDir: resolvedRoot,
    nextCommand,
    forceBuild: options.forceBuild === true,
    logs: buildLogs,
    ...(options.extraEnv !== undefined ? { extraEnv: options.extraEnv } : {}),
    ...(options.buildTimeoutMs !== undefined ? { buildTimeoutMs: options.buildTimeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });

  throwIfServerAborted(options.signal);

  if (options.port !== undefined) {
    await assertPortAvailable(options.port, host);
    const attempt = await launchServerAttempt({
      rootDir: resolvedRoot,
      nextCommand,
      host,
      port: options.port,
      startupTimeoutMs,
      ...(options.maxLogLines !== undefined ? { maxLogLines: options.maxLogLines } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      cageEnabled,
      cageMemoryLimitMb,
      ...(options.extraEnv !== undefined ? { extraEnv: options.extraEnv } : {}),
    });
    if ('handle' in attempt) {
      return attempt.handle;
    }
    throw attempt.error;
  }

  // Ephemeral port allocation has an inherent OS-level TOCTOU window before `next start`
  // binds the socket; retry with a fresh port if another process grabs it in between.
  let lastConflictError: Error | undefined;
  for (let attemptIndex = 0; attemptIndex < MAX_EPHEMERAL_PORT_ATTEMPTS; attemptIndex += 1) {
    throwIfServerAborted(options.signal);
    const port = await findFreePort(host);
    const attempt = await launchServerAttempt({
      rootDir: resolvedRoot,
      nextCommand,
      host,
      port,
      startupTimeoutMs,
      ...(options.maxLogLines !== undefined ? { maxLogLines: options.maxLogLines } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      cageEnabled,
      cageMemoryLimitMb,
      ...(options.extraEnv !== undefined ? { extraEnv: options.extraEnv } : {}),
    });
    if ('handle' in attempt) {
      return attempt.handle;
    }
    lastConflictError = attempt.error;
  }

  throw (
    lastConflictError ??
    new Error(`Failed to bind an ephemeral port after ${MAX_EPHEMERAL_PORT_ATTEMPTS} attempts.`)
  );
}
