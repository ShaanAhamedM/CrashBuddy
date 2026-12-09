import { join } from 'node:path';
import { writeScrubbedWarning } from '../core/warnings.js';
import { ServerLogSpy } from './log-spy.js';
import { waitForServerReady } from './nextjs-server.js';
import {
  spawnManagedProcess,
  type ManagedProcess,
  type StopProcessOptions,
} from './process-tree.js';
import { startStaticServer } from './static-server.js';
import type { StartPlan } from './start-plan.js';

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

  if (plan.kind === 'static') {
    const served = await startStaticServer({
      rootDir: join(options.rootDir, plan.cwdRel),
      port: plan.port,
    });
    return { url: served.url, port: plan.port, label: plan.label, logs, stop: () => served.stop() };
  }

  /** Starts the process and waits until it answers. On failure the process is stopped first. */
  const launch = async (): Promise<ManagedProcess> => {
    const managed = spawnManagedProcess(plan.command, plan.args, {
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
        label: plan.label,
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

  let current = await launch();

  return {
    url,
    port: plan.port,
    label: plan.label,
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
