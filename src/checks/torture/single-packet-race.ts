import { createAbortError, isSignalAborted, throwIfAborted } from '../../core/abort.js';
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
  destroySocketAbruptly,
  readRawHttpResponse,
  writeBufferAndDrain,
  type RawSocket,
} from './raw-tcp-http.js';

const CHECK_ID = 'concurrency/single-packet-race';
const DEFAULT_SINGLE_PACKET_SOCKETS = 15;
const PRE_FLUSH_SETTLE_MS = 15;
const SOCKET_TIMEOUT_MS = 5_000;
export const SINGLE_PACKET_PROBE_CODE = 'CRASHBUDDY-SP-COUPON-1';
const SINGLE_PACKET_PROBE_USER = 'crashbuddy-sp-user-1';

export interface SinglePacketRaceOptions {
  readonly concurrency?: number;
}

const SINGLE_PACKET_ABORT_MESSAGE = 'Single-packet race aborted.';

function waitPreFlushBarrier(
  readySockets: readonly RawSocket[],
  ms: number,
  signal?: AbortSignal,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  if (isSignalAborted(signal)) {
    return Promise.reject(createAbortError(signal, SINGLE_PACKET_ABORT_MESSAGE));
  }

  const alreadyBroken = readySockets.find((socket) => socket.destroyed || !socket.writable);
  if (alreadyBroken !== undefined) {
    return Promise.resolve({
      ok: false,
      reason: 'Staged socket closed before the last-byte write barrier.',
    });
  }

  return new Promise((resolveBarrier, rejectBarrier) => {
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      for (const socket of readySockets) {
        socket.removeListener('close', onSocketClosed);
        socket.removeListener('error', onSocketError);
      }
    };

    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectBarrier(createAbortError(signal, SINGLE_PACKET_ABORT_MESSAGE));
    };

    const onSocketClosed = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveBarrier({
        ok: false,
        reason: 'Peer closed a staged socket before the last-byte write barrier.',
      });
    };

    const onSocketError = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveBarrier({
        ok: false,
        reason: `Staged socket error before the last-byte write barrier: ${sanitizeForTerminal(err.message)}`,
      });
    };

    for (const socket of readySockets) {
      socket.once('close', onSocketClosed);
      socket.once('error', onSocketError);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolveBarrier({ ok: true });
    }, ms);
    timer.unref();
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
  throwIfAborted(options.signal, SINGLE_PACKET_ABORT_MESSAGE);

  const targetUrl = resolveSafeProbeUrl(options.baseUrl, options.path);
  const requestBuf = buildHttp1PostRequestBuffer(targetUrl, options.body);
  const prefix = requestBuf.subarray(0, requestBuf.length - 1);
  const finalByte = requestBuf.subarray(requestBuf.length - 1);
  const sockets: RawSocket[] = [];
  const errors: string[] = [];

  const stageAbort = new AbortController();
  let firstStageError: string | undefined;
  const onCallerAbort = (): void => {
    stageAbort.abort(createAbortError(options.signal, SINGLE_PACKET_ABORT_MESSAGE));
  };
  options.signal?.addEventListener('abort', onCallerAbort, { once: true });

  try {
    // Stage 1: Connect all sockets in parallel and flush everything except the final 1 byte.
    // If any socket fails before the write barrier, abort all sibling pending connects/writes
    // immediately so no sockets linger open or fire a degraded partial burst.
    const staged = await Promise.allSettled(
      Array.from({ length: options.concurrency }, async () => {
        let socket: RawSocket | undefined;
        try {
          socket = await connectRawSocket(targetUrl, {
            timeoutMs: SOCKET_TIMEOUT_MS,
            signal: stageAbort.signal,
          });
          sockets.push(socket);
          if (stageAbort.signal.aborted) {
            destroySocketAbruptly(socket);
            throw createAbortError(stageAbort.signal, SINGLE_PACKET_ABORT_MESSAGE);
          }
          await writeBufferAndDrain(socket, prefix, {
            timeoutMs: SOCKET_TIMEOUT_MS,
            signal: stageAbort.signal,
          });
          return socket;
        } catch (stageErr: unknown) {
          if (socket !== undefined && !socket.destroyed) {
            destroySocketAbruptly(socket);
          }
          if (!stageAbort.signal.aborted) {
            const msg = stageErr instanceof Error ? stageErr.message : String(stageErr);
            firstStageError = sanitizeForTerminal(msg);
            stageAbort.abort(
              stageErr instanceof Error ? stageErr : new Error(msg),
            );
          }
          throw stageErr;
        }
      }),
    );

    throwIfAborted(options.signal, SINGLE_PACKET_ABORT_MESSAGE);

    const readySockets: RawSocket[] = [];
    for (const outcome of staged) {
      if (outcome.status === 'fulfilled') {
        readySockets.push(outcome.value);
      } else {
        const msg = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        errors.push(sanitizeForTerminal(msg));
      }
    }

    if (firstStageError !== undefined) {
      return { responses: [], errors: [firstStageError] };
    }

    if (readySockets.length < options.concurrency) {
      return { responses: [], errors };
    }

    const barrier = await waitPreFlushBarrier(readySockets, PRE_FLUSH_SETTLE_MS, options.signal);
    if (!barrier.ok) {
      return { responses: [], errors: [barrier.reason] };
    }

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
        try {
          socket.write(finalByte);
        } catch (writeErr: unknown) {
          socket.destroy(
            writeErr instanceof Error ? writeErr : new Error(String(writeErr)),
          );
        }
      }
    }

    const settledReads = await Promise.allSettled(readPromises);
    throwIfAborted(options.signal, SINGLE_PACKET_ABORT_MESSAGE);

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
    options.signal?.removeEventListener('abort', onCallerAbort);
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
    requiresServer: true,
    needsApiRoutes: true,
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
      const unexercised: string[] = [];
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];
      const warnings: string[] = [];

      for (const target of targets) {
        throwIfAborted(ctx.signal, SINGLE_PACKET_ABORT_MESSAGE);

        const safePath = sanitizeForTerminal(target.urlPath);
        try {
          const { body, readWarning } = await buildTransactionalPayload(
            ctx.discovery.rootDir,
            target.filePath,
            {
              probeUser: SINGLE_PACKET_PROBE_USER,
              probeCode: SINGLE_PACKET_PROBE_CODE,
            },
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
            } else if (succeeded.length === 0) {
              // Nothing got through to the handler (login required, validation error, 404...), so no race was tested.
              const statuses = Array.from(new Set(burst.responses.map((res) => res.status))).sort(
                (a, b) => a - b,
              );
              unexercised.push(`POST ${safePath} (HTTP ${statuses.join('/')})`);
            }
            continue;
          }

          const followUp = await probeHttp({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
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
          if (isSignalAborted(ctx.signal)) {
            throw error;
          }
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

      if (unexercised.length === targets.length) {
        return {
          id: CHECK_ID,
          passed: true,
          skipped: true,
          severity: 'info',
          summary:
            'No transactional route could be exercised: no request got past login or validation, so no race was tested.',
          evidence: [
            `Not exercised: ${unexercised.join(', ')}.`,
            'This probe sends no login credentials, so routes that need a signed-in user are not covered; test them by hand.',
            ...warnings,
          ].join(' '),
          durationMs: elapsedMs(startedAt),
        };
      }

      const exercisedCount = targets.length - unexercised.length;
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary:
          unexercised.length > 0
            ? `Synchronized ${concurrency}-socket last-byte race held firm on ${exercisedCount} of ${targets.length} transactional route(s); ${unexercised.length} could not be exercised.`
            : `Synchronized ${concurrency}-socket last-byte race held firm on ${targets.length} transactional route(s).`,
        evidence: [
          `Tested ${targets.map((t) => `POST ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
          ...(unexercised.length > 0 ? [`Not exercised: ${unexercised.join(', ')}.`] : []),
          ...warnings,
        ].join(' '),
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const singlePacketRaceCheck: CheckPlugin = createSinglePacketRaceCheck();
