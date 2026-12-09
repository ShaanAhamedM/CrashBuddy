import { join } from 'node:path';
import { writeScrubbedWarning } from '../core/warnings.js';
import { ServerLogSpy } from './log-spy.js';
import { waitForServerReady } from './nextjs-server.js';
import { spawnManagedProcess, type StopProcessOptions } from './process-tree.js';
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

export interface ProjectServerHandle {
  readonly url: string;
  readonly port: number;
  readonly label: string;
  readonly logs: ServerLogSpy;
  stop(options?: StopProcessOptions): Promise<void>;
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

  return {
    url,
    port: plan.port,
    label: plan.label,
    logs,
    stop: (stopOptions) => managed.stop(stopOptions),
  };
}
