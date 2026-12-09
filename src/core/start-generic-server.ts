import { stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readTextFile, type IssueSink } from '../discovery/fs-utils.js';
import { findFreePort, assertPortAvailable } from '../harness/port.js';
import { startProjectServer, type ProjectServerHandle } from '../harness/project-server.js';
import { planStart } from '../harness/start-plan.js';
import { startServices, type ServiceHarness } from '../services/service-harness.js';
import type { DiscoveredProject } from '../types/discovery.js';
import {
  DEFAULT_READY_PATH,
  DEFAULT_START_TIMEOUT_SECONDS,
  loadProjectConfig,
  PROJECT_CONFIG_FILE_NAME,
} from './project-config.js';
import { isSignalAborted } from './abort.js';

export type GenericServerOutcome =
  | {
      readonly kind: 'started';
      readonly handle: ProjectServerHandle;
      /** Stand-in services started for the app. The caller must stop them when the audit ends. */
      readonly services?: ServiceHarness;
      readonly warnings: readonly string[];
    }
  /** Nothing to start: no stack was recognised and the project gave no start command. */
  | { readonly kind: 'nothing-to-start' }
  | {
      readonly kind: 'could-not-start';
      readonly reason: string;
      readonly warnings: readonly string[];
    };

const ERROR_LINE_RE =
  /error|exception|fail|cannot|can't|not found|denied|invalid|unexpected|refused|in use/i;
const MAX_OUTPUT_LINE_LENGTH = 200;

/**
 * Turns the multi-line message of a failed start (a headline, then "Recent stderr:" and the app's
 * last output) into one readable line: the headline plus the most telling line of output. Warnings
 * are single-line, and the full output is rarely needed to see what went wrong.
 */
export function summarizeStartFailure(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const headline = (lines[0] ?? 'The app did not start.').replace(/\.$/, '');
  const markerIndex = lines.indexOf('Recent stderr:');
  const output = markerIndex === -1 ? [] : lines.slice(markerIndex + 1);
  const telling = [...output].reverse().find((line) => ERROR_LINE_RE.test(line)) ?? output.at(-1);
  return telling === undefined
    ? `${headline}.`
    : `${headline}. Last output: ${telling.slice(0, MAX_OUTPUT_LINE_LENGTH)}`;
}

export interface GenericServerOptions {
  readonly targetPath: string;
  readonly discovery: DiscoveredProject;
  /** Port from `--port`. A `port` in crashbuddy.json wins over it; otherwise a free one is picked. */
  readonly port?: number;
  readonly signal?: AbortSignal;
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Where npm's own script lives next to this Node, used where `npm.cmd` cannot be started directly. */
async function findNpmCli(): Promise<string | undefined> {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return (await pathExists(candidate)) ? candidate : undefined;
}

/**
 * Starts a project that is not Next.js: the `start` setting from crashbuddy.json if there is one,
 * otherwise the adapter for the detected stack (or the built-in file server for plain HTML).
 * Failing to start is reported as a result, not thrown, so the file checks can still run.
 * A broken crashbuddy.json does throw, because ignoring a command the user wrote would mislead.
 */
export async function startGenericServer(
  options: GenericServerOptions,
): Promise<GenericServerOutcome> {
  const loaded = await loadProjectConfig(options.targetPath);
  const { config } = loaded;
  const warnings = [...loaded.warnings];

  if (
    config.start === undefined &&
    !options.discovery.stacks.some((stack) => stack.id !== 'docker')
  ) {
    return { kind: 'nothing-to-start' };
  }

  const fixedPort = config.port ?? options.port;
  const port = fixedPort ?? (await findFreePort());
  if (fixedPort !== undefined) {
    await assertPortAvailable(fixedPort);
  }

  const npmCliPath = process.platform === 'win32' ? await findNpmCli() : undefined;
  const planned = await planStart({
    rootDir: options.targetPath,
    discovery: options.discovery,
    config,
    port,
    platform: process.platform,
    exists: (relativePath) => pathExists(join(options.targetPath, relativePath)),
    readText: (relativePath) => {
      const issues: IssueSink = [];
      return readTextFile(join(options.targetPath, relativePath), issues);
    },
    ...(npmCliPath !== undefined ? { npmCliPath } : {}),
  });
  if (!planned.ok) {
    return { kind: 'could-not-start', reason: planned.reason, warnings };
  }

  const wantsServices = config.services !== undefined && config.services.length > 0;
  if (wantsServices && planned.plan.kind === 'static') {
    warnings.push(
      `${PROJECT_CONFIG_FILE_NAME}: "services" were ignored because a plain HTML site has no app to connect them to.`,
    );
  }
  // Stand-ins start first so their addresses are in the app's environment when it boots.
  const services =
    wantsServices && planned.plan.kind === 'process'
      ? await startServices(config.services ?? [], { ...process.env, ...config.env })
      : undefined;
  if (services !== undefined) {
    warnings.push(...services.notes);
  }
  const plan =
    services !== undefined
      ? { ...planned.plan, env: { ...planned.plan.env, ...services.env } }
      : planned.plan;

  try {
    const handle = await startProjectServer({
      rootDir: options.targetPath,
      plan,
      readyPath: config.readyPath ?? DEFAULT_READY_PATH,
      startupTimeoutMs: (config.startTimeoutSeconds ?? DEFAULT_START_TIMEOUT_SECONDS) * 1000,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    return { kind: 'started', handle, ...(services !== undefined ? { services } : {}), warnings };
  } catch (error: unknown) {
    await services?.stop();
    if (isSignalAborted(options.signal)) {
      throw error;
    }
    return {
      kind: 'could-not-start',
      reason: summarizeStartFailure(error instanceof Error ? error.message : String(error)),
      warnings,
    };
  }
}
