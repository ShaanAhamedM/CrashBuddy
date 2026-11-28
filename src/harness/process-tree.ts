import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const DEFAULT_STOP_GRACE_PERIOD_MS = 5_000;
const DEFAULT_FORCE_KILL_WAIT_MS = 2_000;
const GROUP_POLL_INTERVAL_MS = 25;
const TASKKILL_TIMEOUT_MS = 5_000;

export interface ProcessExitState {
  exited: boolean;
  closed: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

export interface StopProcessOptions {
  readonly gracePeriodMs?: number;
  readonly forceKillWaitMs?: number;
}

export interface SpawnManagedOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly onStdout?: (chunk: Buffer) => void;
  readonly onStderr?: (chunk: Buffer) => void;
  readonly onWarning?: (message: string) => void;
}

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly state: ProcessExitState;
  /** Resolves immediately when the direct child emits 'exit' or 'error'. */
  readonly exitPromise: Promise<ProcessExitState>;
  /** Resolves once the child has exited and all stdio pipes have closed (or on 'error'). */
  readonly closePromise: Promise<ProcessExitState>;
  /**
   * Idempotently terminates the child and its entire process tree, destroys stdio
   * streams, unrefs the handle, and removes signal registrations. Never rejects.
   */
  stop(options?: StopProcessOptions): Promise<void>;
}

export interface ShutdownHook {
  readonly stop: () => Promise<void>;
  readonly forceKillSync: () => void;
}

const activeProcesses = new Set<ShutdownHook>();
let signalHandlersInstalled = false;
let signalShutdownInProgress = false;

function isErrnoWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code;
}

function exitCodeForSignal(signal: NodeJS.Signals): number {
  if (signal === 'SIGHUP') {
    return 129;
  }
  if (signal === 'SIGINT') {
    return 130;
  }
  return 143;
}

/**
 * Checks whether any process still belongs to the POSIX process group `-pid`.
 * Uses signal 0 (existence probe only; does not deliver a signal).
 */
export function isPosixProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error: unknown) {
    if (isErrnoWithCode(error, 'ESRCH')) {
      return false;
    }
    return isErrnoWithCode(error, 'EPERM');
  }
}

/**
 * Terminates a child process and its entire descendant tree on both POSIX and Windows.
 * On POSIX, signals the negative PID (process group). On Windows, invokes `taskkill /T /F`
 * without a shell and falls back to `child.kill()`.
 */
export function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) {
    return;
  }

  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      shell: false,
      windowsHide: true,
      timeout: TASKKILL_TIMEOUT_MS,
    });
    if (result.error === undefined && (result.status === 0 || result.status === 128)) {
      return;
    }

    try {
      child.kill();
    } catch (error: unknown) {
      if (!isErrnoWithCode(error, 'ESRCH') && !isErrnoWithCode(error, 'EPERM')) {
        throw error;
      }
    }
    return;
  }

  try {
    process.kill(-pid, signal);
    return;
  } catch (error: unknown) {
    if (isErrnoWithCode(error, 'ESRCH')) {
      return;
    }
    if (!isErrnoWithCode(error, 'EPERM')) {
      throw error;
    }
  }

  try {
    child.kill(signal);
  } catch (error: unknown) {
    if (!isErrnoWithCode(error, 'ESRCH') && !isErrnoWithCode(error, 'EPERM')) {
      throw error;
    }
  }
}

/**
 * Waits for `promise` up to `timeoutMs`. Uses an unref'd timer that is always
 * cleared on settlement so it can never leak or keep the event loop alive.
 * Rejections occurring before timeout propagate normally; late rejections after
 * timeout are absorbed so they never become unhandled promise rejections.
 */
export async function waitWithTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  if (timeoutMs <= 0) {
    void promise.catch((lateError: unknown) => {
      return lateError;
    });
    return false;
  }

  let timer: NodeJS.Timeout | undefined;
  let didTimeOut = false;
  try {
    const timedOut = await Promise.race([
      promise.then(
        () => false,
        (error: unknown) => {
          if (didTimeOut) {
            return true;
          }
          throw error;
        },
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          didTimeOut = true;
          resolve(true);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
    return !timedOut;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function waitForPosixGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  if (process.platform === 'win32' || !isPosixProcessGroupAlive(pid)) {
    return true;
  }

  const deadline = performance.now() + Math.max(0, timeoutMs);
  while (performance.now() < deadline) {
    const remaining = deadline - performance.now();
    const sleepMs = Math.min(GROUP_POLL_INTERVAL_MS, Math.max(1, remaining));
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, sleepMs);
      timer.unref();
    });
    if (!isPosixProcessGroupAlive(pid)) {
      return true;
    }
  }

  return !isPosixProcessGroupAlive(pid);
}

function forceKillAllActiveSync(): void {
  for (const entry of Array.from(activeProcesses)) {
    entry.forceKillSync();
  }
  activeProcesses.clear();
}

function terminateForSignal(signal: NodeJS.Signals): void {
  uninstallSignalHandlers();
  if (process.listenerCount(signal) > 0) {
    return;
  }
  if (process.platform === 'win32') {
    process.exit(exitCodeForSignal(signal));
  }
  try {
    process.kill(process.pid, signal);
  } catch {
    process.exit(exitCodeForSignal(signal));
  }
}

function handleTerminationSignal(signal: NodeJS.Signals): void {
  if (signalShutdownInProgress) {
    // A second signal while shutting down escalates immediately so double Ctrl+C
    // kills every detached child tree instead of orphaning it.
    forceKillAllActiveSync();
    signalShutdownInProgress = false;
    terminateForSignal(signal);
    return;
  }

  signalShutdownInProgress = true;
  const entries = Array.from(activeProcesses);

  void Promise.allSettled(entries.map((entry) => entry.stop())).then(() => {
    signalShutdownInProgress = false;
    terminateForSignal(signal);
  });
}

const onSigInt = (): void => {
  handleTerminationSignal('SIGINT');
};

const onSigTerm = (): void => {
  handleTerminationSignal('SIGTERM');
};

const onSigHup = (): void => {
  handleTerminationSignal('SIGHUP');
};

const onProcessExit = (): void => {
  forceKillAllActiveSync();
};

function installSignalHandlers(): void {
  if (signalHandlersInstalled) {
    return;
  }
  signalHandlersInstalled = true;
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);
  if (process.platform !== 'win32') {
    process.on('SIGHUP', onSigHup);
  }
  process.on('exit', onProcessExit);
}

function uninstallSignalHandlers(): void {
  if (!signalHandlersInstalled) {
    return;
  }
  signalHandlersInstalled = false;
  process.off('SIGINT', onSigInt);
  process.off('SIGTERM', onSigTerm);
  if (process.platform !== 'win32') {
    process.off('SIGHUP', onSigHup);
  }
  process.off('exit', onProcessExit);
}

function registerActiveProcess(entry: ShutdownHook): void {
  activeProcesses.add(entry);
  installSignalHandlers();
}

function unregisterActiveProcess(entry: ShutdownHook): void {
  activeProcesses.delete(entry);
  if (activeProcesses.size === 0 && !signalShutdownInProgress) {
    uninstallSignalHandlers();
  }
}

/**
 * Registers an external async resource (such as a Playwright BrowserSession) with the
 * single process-wide SIGINT/SIGTERM/SIGHUP/exit shutdown coordinator. Returns an
 * idempotent unregister function.
 */
export function registerShutdownHook(hook: ShutdownHook): () => void {
  registerActiveProcess(hook);
  return () => {
    unregisterActiveProcess(hook);
  };
}

/** Returns the count of currently tracked managed child processes (useful for diagnostics/tests). */
export function getActiveManagedProcessCount(): number {
  return activeProcesses.size;
}

/**
 * Spawns a child process directly (never via a shell) inside its own process group on
 * POSIX and registers it with the process-wide signal/exit cleanup registry.
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: SpawnManagedOptions,
): ManagedProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const state: ProcessExitState = {
    exited: false,
    closed: false,
    code: null,
    signal: null,
  };

  let resolveExit: (exitState: ProcessExitState) => void = () => {
    // Assigned synchronously inside the Promise executor below.
  };
  const exitPromise = new Promise<ProcessExitState>((resolve) => {
    resolveExit = resolve;
  });

  let resolveClose: (exitState: ProcessExitState) => void = () => {
    // Assigned synchronously inside the Promise executor below.
  };
  const closePromise = new Promise<ProcessExitState>((resolve) => {
    resolveClose = resolve;
  });

  let treeReaped = false;
  let stopPromise: Promise<void> | undefined;

  const warn = (message: string): void => {
    options.onWarning?.(message);
  };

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
    resolveExit(state);
  };

  const settleClose = (
    code: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ): void => {
    settleExit(code, signal, error);
    if (state.closed) {
      return;
    }
    state.closed = true;
    // Probe the process group immediately on close (before any PID reuse is possible).
    // If no grandchildren remain, mark the tree reaped and unregister immediately so a
    // later stop() never touches a potentially recycled PID and no registry entry leaks.
    if (
      child.pid === undefined ||
      process.platform === 'win32' ||
      !isPosixProcessGroupAlive(child.pid)
    ) {
      treeReaped = true;
      unregisterActiveProcess(registryEntry);
    }
    resolveClose(state);
  };

  if (options.onStdout !== undefined) {
    const handler = options.onStdout;
    child.stdout?.on('data', (chunk: Buffer) => {
      handler(chunk);
    });
  }

  if (options.onStderr !== undefined) {
    const handler = options.onStderr;
    child.stderr?.on('data', (chunk: Buffer) => {
      handler(chunk);
    });
  }

  child.once('error', (error: Error) => {
    settleClose(null, null, error);
  });

  child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
    settleExit(code, signal);
  });

  child.once('close', (code: number | null, signal: NodeJS.Signals | null) => {
    settleClose(code, signal);
  });

  const needsTermination = (): boolean => {
    if (treeReaped || child.pid === undefined) {
      return false;
    }
    if (!state.closed) {
      return true;
    }
    return process.platform !== 'win32' && isPosixProcessGroupAlive(child.pid);
  };

  const safeKill = (signal: NodeJS.Signals): void => {
    try {
      killProcessTree(child, signal);
    } catch (error: unknown) {
      warn(`Failed to send ${signal} to process tree (pid=${String(child.pid)}): ${String(error)}`);
    }
  };

  const forceKillSync = (): void => {
    if (needsTermination()) {
      safeKill('SIGKILL');
    }
    treeReaped = true;
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.unref();
  };

  const stop = (stopOptions: StopProcessOptions = {}): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }

    const gracePeriodMs = stopOptions.gracePeriodMs ?? DEFAULT_STOP_GRACE_PERIOD_MS;
    const forceKillWaitMs = stopOptions.forceKillWaitMs ?? DEFAULT_FORCE_KILL_WAIT_MS;

    stopPromise = (async () => {
      try {
        if (needsTermination()) {
          const graceStart = performance.now();
          safeKill('SIGTERM');

          if (!state.closed) {
            await waitWithTimeout(closePromise, gracePeriodMs);
          }

          if (process.platform !== 'win32' && child.pid !== undefined) {
            const remainingGrace = gracePeriodMs - (performance.now() - graceStart);
            if (remainingGrace > 0) {
              await waitForPosixGroupExit(child.pid, remainingGrace);
            }
          }

          if (needsTermination()) {
            safeKill('SIGKILL');
            if (!state.closed) {
              await waitWithTimeout(closePromise, forceKillWaitMs);
            }
            if (process.platform !== 'win32' && child.pid !== undefined) {
              await waitForPosixGroupExit(child.pid, forceKillWaitMs);
            }
          }
        }
      } finally {
        treeReaped = true;
        unregisterActiveProcess(registryEntry);
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
      }
    })();

    return stopPromise;
  };

  const registryEntry: ShutdownHook = {
    stop: () => stop(),
    forceKillSync,
  };
  registerActiveProcess(registryEntry);

  return {
    child,
    state,
    exitPromise,
    closePromise,
    stop,
  };
}
