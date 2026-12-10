import { join } from 'node:path';
import { throwIfAborted } from '../core/abort.js';
import { writeScrubbedWarning } from '../core/warnings.js';
import { ServerLogSpy } from './log-spy.js';
import { waitForServerReady } from './nextjs-server.js';
import {
  spawnManagedProcess,
  type ManagedProcess,
  type StopProcessOptions,
} from './process-tree.js';
import { startStaticServer } from './static-server.js';
import type { StartPlan, StepPlan } from './start-plan.js';

const HOST = '127.0.0.1';
const DEFAULT_STARTUP_TIMEOUT_MS = 60_000;

export interface ProjectServerOptions {
  readonly rootDir: string;
  readonly plan: StartPlan;
  readonly readyPath?: string;
  readonly startupTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** How a restart went. A failure carries the app's own start-up message, which may be long. */
export type RestartOutcome =
  | { readonly ok: true; readonly readyAfterMs: number }
  | { readonly ok: false; readonly message: string };

export interface ProjectServerHandle {
  readonly url: string;
  readonly port: number;
  readonly label: string;
  readonly logs: ServerLogSpy;
  stop(options?: StopProcessOptions): Promise<void>;
  /**
   * Stops the app and starts it again the same way, on the same port. Not available for the
   * built-in file server, which has no app process to restart.
   */
  readonly restart?: () => Promise<RestartOutcome>;
}

const PREPARE_TIMEOUT_MS = 240_000;

/** Runs the build step to the end. Never throws: a failure comes back as a short message. */
async function runPrepareStep(
  options: ProjectServerOptions,
  step: StepPlan,
  logs: ServerLogSpy,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly message: string }> {
  const { plan } = options;
  const managed = spawnManagedProcess(step.command, step.args, {
    cwd: join(options.rootDir, plan.cwdRel),
    env: { ...process.env, ...plan.env },
    onStdout: (chunk) => {
      logs.push('stdout', chunk);
    },
    onStderr: (chunk) => {
      logs.push('stderr', chunk);
    },
    onWarning: (message) => {
      writeScrubbedWarning(message);
    },
  });
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => {
      resolve('timeout');
    }, PREPARE_TIMEOUT_MS);
  });
  const abort = (): void => {
    void managed.stop();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    const outcome = await Promise.race([managed.closePromise, timedOut]);
    throwIfAborted(options.signal, 'Project start cancelled.');
    if (outcome === 'timeout') {
      return { ok: false, message: `"${step.label}" took longer than 4 minutes.` };
    }
    if (outcome.error !== undefined) {
      return { ok: false, message: `"${step.label}" could not be started.` };
    }
    return outcome.code === 0
      ? { ok: true }
      : { ok: false, message: `"${step.label}" failed (exit code ${String(outcome.code)}).` };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    options.signal?.removeEventListener('abort', abort);
    await managed.stop();
  }
}

function missingProgramMessage(command: string): string {
  return `Could not run "${command}". Is it installed and on your PATH? You can also start the app yourself and run CrashBuddy with --url.`;
}

/**
 * Starts the project the way the plan says and waits until it answers on its port. The program is
 * run directly (never through a shell) in its own process group, so `stop` ends the whole tree.
 * On any failure the process is stopped before the error is thrown.
 */
export async function startProjectServer(
  options: ProjectServerOptions,
): Promise<ProjectServerHandle> {
  const { plan } = options;
  const url = `http://${HOST}:${String(plan.port)}`;
  const logs = new ServerLogSpy();
  let active = { args: plan.args, label: plan.label };

  if (plan.kind === 'static') {
    const served = await startStaticServer({
      rootDir: join(options.rootDir, plan.cwdRel),
      port: plan.port,
    });
    return { url: served.url, port: plan.port, label: plan.label, logs, stop: () => served.stop() };
  }

  /** Starts the process and waits until it answers. On failure the process is stopped first. */
  const launch = async (): Promise<ManagedProcess> => {
    const managed = spawnManagedProcess(plan.command, active.args, {
      cwd: join(options.rootDir, plan.cwdRel),
      env: { ...process.env, ...plan.env },
      onStdout: (chunk) => {
        logs.push('stdout', chunk);
      },
      onStderr: (chunk) => {
        logs.push('stderr', chunk);
      },
      onWarning: (message) => {
        writeScrubbedWarning(message);
      },
    });

    try {
      await waitForServerReady({
        host: HOST,
        port: plan.port,
        url,
        label: active.label,
        ...(options.readyPath !== undefined ? { readyPath: options.readyPath } : {}),
        startupTimeoutMs: options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        logs,
        managed,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      });
    } catch (error: unknown) {
      await managed.stop();
      const spawnError = managed.state.error;
      if (spawnError !== undefined && 'code' in spawnError && spawnError.code === 'ENOENT') {
        throw new Error(missingProgramMessage(plan.command), { cause: error });
      }
      throw error;
    }
    return managed;
  };

  if (plan.prepare !== undefined) {
    const built = await runPrepareStep(options, plan.prepare, logs);
    if (!built.ok) {
      if (plan.fallback === undefined) {
        throw new Error(built.message);
      }
      writeScrubbedWarning(
        `Warning: ${built.message} CrashBuddy will test your dev server instead, which shows developer-only pages that a real deployment would not.\n`,
      );
      active = { args: plan.fallback.args, label: plan.fallback.label };
    }
  }

  let current = await launch();

  return {
    url,
    port: plan.port,
    label: active.label,
    logs,
    stop: (stopOptions) => current.stop(stopOptions),
    restart: async () => {
      const startedAt = performance.now();
      await current.stop();
      try {
        current = await launch();
      } catch (error: unknown) {
        return { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      return { ok: true, readyAfterMs: Math.round(performance.now() - startedAt) };
    },
  };
}
