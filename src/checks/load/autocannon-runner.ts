import autocannon from 'autocannon';
import { resolveSafeProbeUrl } from '../http-probe.js';

export type AutocannonHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface AutocannonBurstOptions {
  readonly baseUrl: string;
  readonly path: string;
  readonly method?: AutocannonHttpMethod;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly connections: number;
  readonly amount?: number;
  readonly durationSeconds?: number;
  readonly timeoutSeconds?: number;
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

/** Runs an autocannon HTTP burst against a validated same-origin target path. */
export async function runAutocannonBurst(
  options: AutocannonBurstOptions,
): Promise<AutocannonBurstMetrics> {
  const safeUrl = resolveSafeProbeUrl(options.baseUrl, options.path).toString();
  const statusCodeCounts: Record<number, number> = {};

  const requestHeaders: Record<string, string> = options.headers !== undefined
    ? { ...options.headers }
    : {};

  const result = await new Promise<autocannon.Result>((resolve, reject) => {
    const autocannonOptions: autocannon.Options = {
      url: safeUrl,
      method: options.method ?? 'GET',
      connections: options.connections,
      timeout: options.timeoutSeconds ?? 5,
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

    autocannon(autocannonOptions, (err: unknown, res: autocannon.Result) => {
      if (err !== null && err !== undefined) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      resolve(res);
    });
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
