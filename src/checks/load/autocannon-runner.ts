import autocannon from 'autocannon';
import { isSignalAborted } from '../../core/abort.js';
import { resolveSafeProbeUrl } from '../http-probe.js';

export type AutocannonHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AutocannonBurstOptions {
  readonly baseUrl: string;
  readonly path: string;
  /** Optional list of paths cycled across connections within a single burst. */
  readonly paths?: readonly string[];
  readonly method?: AutocannonHttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly connections: number;
  readonly amount?: number;
  readonly durationSeconds?: number;
  readonly timeoutSeconds?: number;
  readonly overallTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface AutocannonBurstMetrics {
  readonly url: string;
  readonly totalRequests: number;
  readonly requestsPerSec: number;
  readonly p99LatencyMs: number;
  readonly status2xx: number;
  readonly status3xx: number;
  readonly status4xx: number;
  readonly status5xx: number;
  readonly status429: number;
  readonly timeouts: number;
  readonly errors: number;
  readonly statusCodeCounts: Readonly<Record<number, number>>;
}

function validatePositiveInt(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, received ${String(value)}.`);
  }
}

function validatePositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive finite number, received ${String(value)}.`);
  }
}

function mergeStatusStats(
  statusCodeCounts: Record<number, number>,
  stats: autocannon.Result['statusCodeStats'],
): void {
  if (stats === undefined) {
    return;
  }
  for (const [codeKey, entry] of Object.entries(stats)) {
    const code = Number(codeKey);
    const count = entry?.count;
    if (Number.isInteger(code) && typeof count === 'number' && count > 0) {
      statusCodeCounts[code] = Math.max(statusCodeCounts[code] ?? 0, count);
    }
  }
}

function stopAutocannonSafely(instance: autocannon.Instance | undefined): void {
  if (instance === undefined) {
    return;
  }
  try {
    instance.stop();
  } catch (stopError: unknown) {
    // Only rethrow if something truly unexpected failed outside teardown; stopping an already-finished
    // instance can throw harmlessly in older autocannon internals.
    if (!(stopError instanceof Error)) {
      throw new Error(`Unexpected failure stopping autocannon instance: ${String(stopError)}`, {
        cause: stopError,
      });
    }
  }
}

/**
 * Runs an autocannon HTTP burst against a validated same-origin target path with a strict
 * overall wall-clock watchdog. On stall or cancel the promise rejects immediately; autocannon itself
 * tears down its sockets on its next sampling tick (about one second).
 */
export async function runAutocannonBurst(
  options: AutocannonBurstOptions,
): Promise<AutocannonBurstMetrics> {
  const safeUrl = resolveSafeProbeUrl(options.baseUrl, options.path).toString();
  const safeRequests: autocannon.Request[] | undefined =
    options.paths !== undefined && options.paths.length > 0
      ? options.paths.map((candidatePath) => {
          const resolved = resolveSafeProbeUrl(options.baseUrl, candidatePath);
          return {
            method: options.method ?? 'GET',
            path: `${resolved.pathname}${resolved.search}`,
          };
        })
      : undefined;
  validatePositiveInt(options.connections, 'connections');

  const timeoutSeconds = options.timeoutSeconds ?? 5;
  validatePositiveFinite(timeoutSeconds, 'timeoutSeconds');

  if (options.amount !== undefined) {
    validatePositiveInt(options.amount, 'amount');
  }
  if (options.durationSeconds !== undefined) {
    validatePositiveFinite(options.durationSeconds, 'durationSeconds');
  }

  const defaultOverallMs = Math.max(
    15_000,
    Math.ceil(((options.durationSeconds ?? 0) + timeoutSeconds * 3) * 1_000),
  );
  const overallTimeoutMs = options.overallTimeoutMs ?? defaultOverallMs;
  validatePositiveFinite(overallTimeoutMs, 'overallTimeoutMs');

  if (isSignalAborted(options.signal)) {
    throw new Error('Autocannon burst aborted before start.');
  }

  const statusCodeCounts: Record<number, number> = {};
  const requestHeaders: Record<string, string> =
    options.headers !== undefined ? { ...options.headers } : {};

  const result = await new Promise<autocannon.Result>((resolve, reject) => {
    let settled = false;
    let instance: autocannon.Instance | undefined;

    const cleanup = (): void => {
      clearTimeout(watchdogTimer);
      options.signal?.removeEventListener('abort', onSignalAbort);
    };

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      stopAutocannonSafely(instance);
      reject(error);
    };

    const onSignalAbort = (): void => {
      fail(new Error('Autocannon burst aborted by caller signal.'));
    };

    const watchdogTimer = setTimeout(() => {
      fail(
        new Error(
          `Autocannon burst timed out after ${overallTimeoutMs}ms against ${safeUrl}.`,
        ),
      );
    }, overallTimeoutMs);
    watchdogTimer.unref();

    options.signal?.addEventListener('abort', onSignalAbort, { once: true });

    const autocannonOptions: autocannon.Options = {
      url: safeUrl,
      method: options.method ?? 'GET',
      connections: options.connections,
      timeout: timeoutSeconds,
      ...(safeRequests !== undefined ? { requests: safeRequests } : {}),
      ...(options.amount !== undefined ? { amount: options.amount } : {}),
      ...(options.durationSeconds !== undefined ? { duration: options.durationSeconds } : {}),
      ...(Object.keys(requestHeaders).length > 0 ? { headers: requestHeaders } : {}),
      ...(options.body !== undefined ? { body: options.body } : {}),
      setupClient: (client: autocannon.Client): void => {
        client.on('response', (statusCode: number) => {
          statusCodeCounts[statusCode] = (statusCodeCounts[statusCode] ?? 0) + 1;
        });
      },
    };

    try {
      instance = autocannon(autocannonOptions, (err: unknown, res: autocannon.Result) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (err !== null && err !== undefined) {
          reject(err instanceof Error ? err : new Error(String(err)));
          return;
        }
        resolve(res);
      });
    } catch (spawnError: unknown) {
      fail(spawnError instanceof Error ? spawnError : new Error(String(spawnError)));
    }
  });

  mergeStatusStats(statusCodeCounts, result.statusCodeStats);

  return {
    url: safeUrl,
    totalRequests: result.requests.total,
    requestsPerSec: Math.round(result.requests.average * 10) / 10,
    p99LatencyMs: Math.round(result.latency.p99 * 10) / 10,
    status2xx: result['2xx'],
    status3xx: result['3xx'],
    status4xx: result['4xx'],
    status5xx: result['5xx'],
    status429: statusCodeCounts[429] ?? 0,
    timeouts: result.timeouts,
    errors: result.errors,
    statusCodeCounts,
  };
}
