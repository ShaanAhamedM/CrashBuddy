import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { ServerLogSpy } from './log-spy.js';
import { ensureNextProductionBuild, resolveNextBinary } from './next-build.js';
import { findFreePort } from './port.js';

const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const STOP_GRACE_PERIOD_MS = 5_000;
const FORCE_KILL_WAIT_MS = 2_000;
const POLL_INTERVAL_MS = 150;
const HEALTH_REQUEST_TIMEOUT_MS = 1_500;

export interface NextJsServerOptions {
  readonly rootDir: string;
  readonly port?: number;
  readonly forceBuild?: boolean;
  readonly startupTimeoutMs?: number;
  readonly maxLogLines?: number;
}

export interface NextJsServerHandle {
  readonly url: string;
  readonly port: number;
  readonly logs: ServerLogSpy;
  stop(): Promise<void>;
}

interface ChildExitState {
  exited: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

function isErrnoWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function killChildTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error: unknown) {
      if (isErrnoWithCode(error, 'ESRCH')) {
        return;
      }
      throw error;
    }
  }

  try {
    child.kill(signal);
  } catch (error: unknown) {
    if (!isErrnoWithCode(error, 'ESRCH')) {
      throw error;
    }
  }
}

async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = await Promise.race([
      promise.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(true);
        }, timeoutMs);
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function formatRecentStderr(logs: ServerLogSpy, limit: number = 15): string {
  const stderr = logs.getStderr().slice(-limit);
  if (stderr.length === 0) {
    return '(no stderr output captured)';
  }
  return stderr.map((entry) => entry.line).join('\n');
}

async function waitForServerReady(options: {
  readonly url: string;
  readonly startupTimeoutMs: number;
  readonly logs: ServerLogSpy;
  readonly state: ChildExitState;
  readonly exitPromise: Promise<ChildExitState>;
}): Promise<void> {
  const deadline = Date.now() + options.startupTimeoutMs;

  while (Date.now() < deadline) {
    if (options.state.exited) {
      break;
    }

    try {
      const response = await fetch(`${options.url}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(HEALTH_REQUEST_TIMEOUT_MS),
      });
      try {
        await response.body?.cancel();
      } catch (cancelError: unknown) {
        options.logs.push('stderr', `Health check response cleanup error: ${String(cancelError)}\n`);
      }
      return;
    } catch (pollError: unknown) {
      if (options.state.exited) {
        break;
      }
      if (Date.now() >= deadline) {
        const reason = pollError instanceof Error ? pollError.message : String(pollError);
        throw new Error(
          `Timed out after ${options.startupTimeoutMs}ms waiting for Next.js at ${options.url} (${reason}).\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
          { cause: pollError },
        );
      }

      const remaining = deadline - Date.now();
      const sleepMs = Math.min(POLL_INTERVAL_MS, Math.max(10, remaining));
      await waitWithTimeout(options.exitPromise, sleepMs);
    }
  }

  if (options.state.exited) {
    const errorMsg =
      options.state.error !== undefined ? ` error="${options.state.error.message}"` : '';
    throw new Error(
      `Next.js server exited early before becoming ready (code=${String(options.state.code)}, signal=${String(options.state.signal)}${errorMsg}).\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
    );
  }

  throw new Error(
    `Timed out after ${options.startupTimeoutMs}ms waiting for Next.js at ${options.url}.\nRecent stderr:\n${formatRecentStderr(options.logs)}`,
  );
}

/**
 * Starts a target Next.js app in production mode on 127.0.0.1, builds it if needed,
 * captures stdout/stderr logs in a ServerLogSpy, and exposes an idempotent stop() handle.
 */
export async function startNextJsServer(
  options: NextJsServerOptions,
): Promise<NextJsServerHandle> {
  const resolvedRoot = resolve(options.rootDir);
  const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const logs = new ServerLogSpy(options.maxLogLines);

  const nextBin = await resolveNextBinary(resolvedRoot);
  await ensureNextProductionBuild({
    rootDir: resolvedRoot,
    nextBin,
    forceBuild: options.forceBuild === true,
    logs,
  });

  const port = options.port ?? (await findFreePort('127.0.0.1'));
  const url = `http://127.0.0.1:${port}`;

  const child = spawn(nextBin, ['start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: resolvedRoot,
    shell: process.platform === 'win32',
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      NEXT_TELEMETRY_DISABLED: '1',
    },
  });

  const state: ChildExitState = {
    exited: false,
    code: null,
    signal: null,
  };

  let resolveExit: (exitState: ChildExitState) => void = () => {
    // Assigned synchronously inside the Promise executor below.
  };
  const exitPromise = new Promise<ChildExitState>((resolvePromise) => {
    resolveExit = resolvePromise;
  });

  const settleExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ): void => {
    if (state.exited) {
      return;
    }
    state.exited = true;
    state.code = code;
    state.signal = signal;
    if (error !== undefined) {
      state.error = error;
    }
    logs.flush();
    resolveExit(state);
  };

  child.stdout?.on('data', (chunk: Buffer) => {
    logs.push('stdout', chunk);
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    logs.push('stderr', chunk);
  });

  child.once('error', (error: Error) => {
    logs.push('stderr', `Process error: ${error.message}\n`);
    settleExit(null, null, error);
  });

  child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
    settleExit(code, signal);
  });

  let stopPromise: Promise<void> | undefined;

  const onSigInt = (): void => {
    void stop().finally(() => {
      process.kill(process.pid, 'SIGINT');
    });
  };

  const onSigTerm = (): void => {
    void stop().finally(() => {
      process.kill(process.pid, 'SIGTERM');
    });
  };

  const onParentExit = (): void => {
    if (!state.exited) {
      try {
        killChildTree(child, 'SIGKILL');
      } catch (error: unknown) {
        logs.push('stderr', `Exit cleanup warning: ${String(error)}\n`);
      }
    }
  };

  const removeSignalHandlers = (): void => {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    process.off('exit', onParentExit);
  };

  const stop = (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }

    stopPromise = (async () => {
      removeSignalHandlers();

      if (!state.exited) {
        killChildTree(child, 'SIGTERM');
        const exitedGracefully = await waitWithTimeout(exitPromise, STOP_GRACE_PERIOD_MS);
        if (!exitedGracefully && !state.exited) {
          killChildTree(child, 'SIGKILL');
          await waitWithTimeout(exitPromise, FORCE_KILL_WAIT_MS);
        }
      }

      logs.flush();
    })();

    return stopPromise;
  };

  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  process.on('exit', onParentExit);

  try {
    await waitForServerReady({
      url,
      startupTimeoutMs,
      logs,
      state,
      exitPromise,
    });
  } catch (error: unknown) {
    await stop();
    throw error;
  }

  return {
    url,
    port,
    logs,
    stop,
  };
}
