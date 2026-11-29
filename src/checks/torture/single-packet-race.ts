import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import {
  elapsedMs,
  materializeRoutePath,
  probeHttp,
  resolveSafeProbeUrl,
  type HttpProbeResponse,
} from '../http-probe.js';
import {
  assessRaceResponses,
  buildTransactionalPayload,
  isTransactionalRoute,
} from '../load/double-spend-race.js';
import { requireLoadTargetUrl } from '../load/local-guard.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  buildHttp1PostRequestBuffer,
  connectRawSocket,
  readRawHttpResponse,
  writeBufferAndDrain,
  type RawSocket,
} from './raw-tcp-http.js';

const CHECK_ID = 'concurrency/single-packet-race';
const DEFAULT_SINGLE_PACKET_SOCKETS = 15;
const PRE_FLUSH_SETTLE_MS = 15;
const SOCKET_TIMEOUT_MS = 5_000;

export interface SinglePacketRaceOptions {
  readonly concurrency?: number;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(new Error('Single-packet race aborted.'));
  }
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(new Error('Single-packet race aborted.'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fireSinglePacketRaceBurst(options: {
  readonly baseUrl: string;
  readonly path: string;
  readonly body: string;
  readonly concurrency: number;
  readonly signal?: AbortSignal;
}): Promise<{
  readonly responses: readonly HttpProbeResponse[];
  readonly errors: readonly string[];
}> {
  const targetUrl = resolveSafeProbeUrl(options.baseUrl, options.path);
  const requestBuf = buildHttp1PostRequestBuffer(targetUrl, options.body);
  const prefix = requestBuf.subarray(0, requestBuf.length - 1);
  const finalByte = requestBuf.subarray(requestBuf.length - 1);
  const sockets: RawSocket[] = [];
  const errors: string[] = [];

  try {
    // Stage 1: Connect all sockets in parallel and flush everything except the final 1 byte.
    const staged = await Promise.allSettled(
      Array.from({ length: options.concurrency }, async () => {
        const socket = await connectRawSocket(targetUrl, {
          timeoutMs: SOCKET_TIMEOUT_MS,
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
        });
        sockets.push(socket);
        await writeBufferAndDrain(socket, prefix);
        return socket;
      }),
    );

    const readySockets: RawSocket[] = [];
    for (const outcome of staged) {
      if (outcome.status === 'fulfilled') {
        readySockets.push(outcome.value);
      } else {
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        errors.push(sanitizeForTerminal(msg));
      }
    }

    if (readySockets.length === 0) {
      return { responses: [], errors };
    }

    await sleep(PRE_FLUSH_SETTLE_MS, options.signal);

    // Stage 2: Arm response readers before flushing the final byte synchronously in one tick.
    const readPromises = readySockets.map((socket) =>
      readRawHttpResponse(socket, targetUrl.toString(), {
        timeoutMs: SOCKET_TIMEOUT_MS,
        maxBodyBytes: 64 * 1024,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      }),
    );

    // Flush the remaining 1 byte across every open socket synchronously without yielding ticks.
    // Keep the write half open (`Connection: close`) so servers with allowHalfOpen=false don't
    // drop the socket before async route handlers write HTTP headers.
    for (const socket of readySockets) {
      if (!socket.destroyed && socket.writable) {
        socket.write(finalByte);
      }
    }

    const settledReads = await Promise.allSettled(readPromises);
    const responses: HttpProbeResponse[] = [];
    for (const readOutcome of settledReads) {
      if (readOutcome.status === 'fulfilled') {
        responses.push(readOutcome.value);
      } else {
        const msg =
          readOutcome.reason instanceof Error
            ? readOutcome.reason.message
            : String(readOutcome.reason);
        errors.push(sanitizeForTerminal(msg));
      }
    }

    return { responses, errors };
  } finally {
    for (const socket of sockets) {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
  }
}

/**
 * Creates a raw-socket last-byte-sync race check (`concurrency/single-packet-race`) capable of
 * exposing tight sub-millisecond TOCTOU races that standard async `fetch()` calls may miss.
 */
export function createSinglePacketRaceCheck(options: SinglePacketRaceOptions = {}): CheckPlugin {
  const concurrency = options.concurrency ?? DEFAULT_SINGLE_PACKET_SOCKETS;
  if (!Number.isSafeInteger(concurrency) || concurrency < 2) {
    throw new RangeError(
      `concurrency must be an integer >= 2, received ${String(concurrency)}.`,
    );
  }

  return {
    id: CHECK_ID,
    name: 'Raw-Socket Single-Packet Race Heist',
    category: 'concurrency',
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets: Array<{ readonly urlPath: string; readonly filePath: string }> = [];
      const seen = new Set<string>();
      for (const route of ctx.discovery.apiRoutes) {
        if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
          continue;
        }
        if (route.router !== 'pages' && !route.methods.includes('POST')) {
          continue;
        }
        if (!isTransactionalRoute(route.urlPath)) {
          continue;
        }
        const materialized = materializeRoutePath(route.urlPath);
        if (!seen.has(materialized)) {
          seen.add(materialized);
          targets.push({ urlPath: materialized, filePath: route.filePath });
        }
      }

      if (targets.length === 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No transactional POST API routes discovered for raw-socket last-byte race testing.',
          evidence: 'Zero discovered POST API routes matched redeem/checkout/coupon/transfer keywords.',
          durationMs: elapsedMs(startedAt),
        };
      }

      const raceFindings: string[] = [];
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];
      const warnings: string[] = [];

      for (const target of targets) {
        const safePath = sanitizeForTerminal(target.urlPath);
        try {
          const { body, readWarning } = await buildTransactionalPayload(
            ctx.discovery.rootDir,
            target.filePath,
            { probeUser: 'crashtest-sp-user-1' },
          );
          if (readWarning !== undefined) {
            warnings.push(readWarning);
          }

          const burst = await fireSinglePacketRaceBurst({
            baseUrl: req.localUrl,
            path: target.urlPath,
            body,
            concurrency,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });

          if (burst.errors.length > 0 && burst.responses.length === 0) {
            probeErrors.push(`POST ${safePath}: ${burst.errors[0]}`);
            continue;
          }

          const succeeded = burst.responses.filter(
            (res) => res.status >= 200 && res.status < 300,
          );
          if (succeeded.length < 2) {
            if (burst.errors.length > 0) {
              probeErrors.push(`POST ${safePath}: ${burst.errors[0]}`);
            }
            continue;
          }

          const followUp = await probeHttp({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          });

          const assessment = assessRaceResponses({
            burstResponses: burst.responses,
            followUp,
          });

          if (assessment.isRace) {
            raceFindings.push(
              `POST ${safePath} allowed ${succeeded.length}/${concurrency} single-tick raw-socket 2xx mutations (${assessment.reasons.join('; ')})`,
            );
            affectedTargets.push(safePath);
          } else if (burst.errors.length > 0) {
            probeErrors.push(
              `POST ${safePath}: ${burst.errors.length} raw socket(s) failed (${burst.errors[0]})`,
            );
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`POST ${safePath}: ${sanitizeForTerminal(detail)}`);
        }
      }

      if (raceFindings.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'critical',
          summary: `Raw-socket single-packet race exploit succeeded on ${raceFindings.length} transactional route(s).`,
          evidence: [
            ...raceFindings,
            ...(probeErrors.length > 0 ? [`Socket errors: ${probeErrors.join('; ')}`] : []),
          ].join('; '),
          affectedTarget: affectedTargets.join(', '),
          fixHint:
            'Serialize balance/inventory mutations using database row locks (`SELECT ... FOR UPDATE`), atomic compare-and-set updates, or distributed Redis/DB idempotency keys.',
          durationMs: elapsedMs(startedAt),
        };
      }

      if (probeErrors.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Raw-socket race test hit errors across ${probeErrors.length} endpoint(s).`,
          evidence: probeErrors.join('; '),
          fixHint: 'Ensure transactional POST endpoints remain responsive under parallel TCP connections.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `Synchronized ${concurrency}-socket last-byte race held firm on ${targets.length} transactional route(s).`,
        evidence: [
          `Tested ${targets.map((t) => `POST ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
          ...warnings,
        ].join(' '),
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const singlePacketRaceCheck: CheckPlugin = createSinglePacketRaceCheck();
