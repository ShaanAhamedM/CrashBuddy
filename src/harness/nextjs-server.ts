import { request as httpRequest } from 'node:http';
import { resolve } from 'node:path';
import { ServerLogSpy } from './log-spy.js';
import { ensureNextProductionBuild, resolveNextCommand, type NextCommand } from './next-build.js';
import { assertPortAvailable, findFreePort, validatePort } from './port.js';
import {
  spawnManagedProcess,
  waitWithTimeout,
  type ManagedProcess,
} from './process-tree.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 150;
const HEALTH_REQUEST_TIMEOUT_MS = 1_500;
const MAX_EPHEMERAL_PORT_ATTEMPTS = 3;
const ADDR_IN_USE_RE = /\bEADDRINUSE\b|address already in use/i;

export interface NextJsServerOptions {
  readonly rootDir: string;
  readonly port?: number;
  readonly forceBuild?: boolean;
  readonly startupTimeoutMs?: number;
  readonly buildTimeoutMs?: number;
  readonly maxLogLines?: number;
}

export interface NextJsServerHandle {
  readonly url: string;
  readonly port: number;
  readonly logs: ServerLogSpy;
  stop(): Promise<void>;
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
        path: '/',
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

async function waitForServerReady(options: {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  readonly startupTimeoutMs: number;
  readonly logs: ServerLogSpy;
  readonly managed: ManagedProcess;
}): Promise<void> {
  const deadline = performance.now() + options.startupTimeoutMs;
  const exitAbort = new AbortController();
  if (options.managed.state.exited) {
    exitAbort.abort();
  } else {
    void options.managed.exitPromise.then(() => {
      exitAbort.abort();
    });
  }

  let lastError: unknown;

  while (performance.now() < deadline) {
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
        timeoutMs: Math.min(HEALTH_REQUEST_TIMEOUT_MS, remainingBeforeProbe),
        exitSignal: exitAbort.signal,
      });

      if (options.managed.state.exited) {
        break;
      }
      return;
    } catch (pollError: unknown) {
      lastError = pollError;
      if (options.managed.state.exited) {
        break;
      }

      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        break;
      }

      const sleepMs = Math.min(POLL_INTERVAL_MS, remaining);
      await waitWithTimeout(options.managed.exitPromise, sleepMs);
    }
  }

  if (options.managed.state.exited) {
    const errorMsg =
      options.managed.state.error !== undefined
        ? ` error="${options.managed.state.error.message}"`
        : '';
    throw new Error(
      `Next.js server exited early before becoming ready (code=${String(options.managed.state.code)}, signal=${String(options.managed.state.signal)}${errorMsg}).\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
    );
  }

  const reason =
    lastError instanceof Error ? ` (${lastError.message})` : lastError !== undefined ? ` (${String(lastError)})` : '';
  throw new Error(
    `Timed out after ${options.startupTimeoutMs}ms waiting for Next.js at ${options.url}${reason}.\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
    lastError !== undefined ? { cause: lastError } : undefined,
  );
}

async function launchServerAttempt(options: {
  readonly rootDir: string;
  readonly nextCommand: NextCommand;
  readonly host: string;
  readonly port: number;
  readonly startupTimeoutMs: number;
  readonly maxLogLines?: number;
}): Promise<{ readonly handle: NextJsServerHandle } | { readonly retryablePortConflict: true; readonly error: Error }> {
  const url = `http://${options.host}:${options.port}`;
  const logs = new ServerLogSpy(options.maxLogLines);

  const managed = spawnManagedProcess(
    options.nextCommand.command,
    [...options.nextCommand.baseArgs, 'start', '-H', options.host, '-p', String(options.port)],
    {
      cwd: options.rootDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
      },
      onStdout: (chunk) => {
        logs.push('stdout', chunk);
      },
      onStderr: (chunk) => {
        logs.push('stderr', chunk);
      },
      onWarning: (message) => {
        logs.push('stderr', `${message}\n`);
      },
    },
  );

  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    stopPromise = managed.stop().then(() => {
      logs.flush();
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
    });
  } catch (error: unknown) {
    await stop();
    const err = error instanceof Error ? error : new Error(String(error), { cause: error });
    if (managed.state.exited && stderrIndicatesPortInUse(logs)) {
      return { retryablePortConflict: true, error: err };
    }
    throw err;
  }

  return {
    handle: {
      url,
      port: options.port,
      logs,
      stop,
    },
  };
}

/**
 * Starts a target Next.js app in production mode on 127.0.0.1, builds it if needed,
 * captures runtime stdout/stderr logs in a ServerLogSpy, and exposes an idempotent stop() handle.
 */
export async function startNextJsServer(
  options: NextJsServerOptions,
): Promise<NextJsServerHandle> {
  const resolvedRoot = resolve(options.rootDir);
  const host = '127.0.0.1';
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;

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

  const nextCommand = await resolveNextCommand(resolvedRoot);

  // Use a dedicated log buffer for `next build` so build warnings/output never
  // contaminate runtime server crash indicators in `handle.logs`.
  const buildLogs = new ServerLogSpy();
  await ensureNextProductionBuild({
    rootDir: resolvedRoot,
    nextCommand,
    forceBuild: options.forceBuild === true,
    logs: buildLogs,
    ...(options.buildTimeoutMs !== undefined ? { buildTimeoutMs: options.buildTimeoutMs } : {}),
  });

  if (options.port !== undefined) {
    await assertPortAvailable(options.port, host);
    const attempt = await launchServerAttempt({
      rootDir: resolvedRoot,
      nextCommand,
      host,
      port: options.port,
      startupTimeoutMs,
      ...(options.maxLogLines !== undefined ? { maxLogLines: options.maxLogLines } : {}),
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
    const port = await findFreePort(host);
    const attempt = await launchServerAttempt({
      rootDir: resolvedRoot,
      nextCommand,
      host,
      port,
      startupTimeoutMs,
      ...(options.maxLogLines !== undefined ? { maxLogLines: options.maxLogLines } : {}),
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
