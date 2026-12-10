import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { createAbortError, isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { requireLoadTargetUrl } from './local-guard.js';

const CHECK_ID = 'chaos/unbounded-payload-size';
const DEFAULT_PAYLOAD_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const CHUNK_BYTES = 64 * 1024;
const MAX_RESPONSE_PREVIEW_BYTES = 8 * 1024;
const CONTINUE_FALLBACK_DELAY_MS = 300;
const WRITE_ERROR_GRACE_MS = 25;

// Single immutable 64 KB chunk reused across all oversized payload streams (zero 5 MB allocation).
const SHARED_PAYLOAD_CHUNK: Buffer = Buffer.alloc(CHUNK_BYTES, 0x61);

const PAYLOAD_ROUTE_SEGMENT_RE =
  /(?:^|[-_])(?:upload|uploads|import|file|files|media|attachment|attachments|payload|ingest)(?:$|[-_])/i;

const MUTATION_METHODS = ['POST', 'PUT', 'PATCH'] as const;

const SAFE_REJECTION_STATUSES = new Set([
  301, 302, 303, 307, 308, 400, 401, 403, 404, 405, 413, 415, 422, 429,
]);

export interface UnboundedPayloadSizeOptions {
  readonly payloadBytes?: number;
  readonly timeoutMs?: number;
}

interface PayloadProbeResult {
  readonly status: number;
  readonly bodyPreview: string;
  /** True only when the whole oversized body was handed to the socket before the response arrived. */
  readonly bodyFullySent: boolean;
}

function isUploadLikeRoute(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => PAYLOAD_ROUTE_SEGMENT_RE.test(segment.toLowerCase()));
}

function collectUploadMethods(route: DiscoveredApiRoute): readonly string[] {
  if (route.router === 'pages') {
    return ['POST'];
  }
  return MUTATION_METHODS.filter((method) => route.methods.includes(method));
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function sendOversizedPayload(options: {
  readonly baseUrl: string;
  readonly path: string;
  readonly method: string;
  readonly payloadBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<PayloadProbeResult> {
  if (isSignalAborted(options.signal)) {
    return Promise.reject(
      createAbortError(options.signal, 'Oversized payload request aborted.'),
    );
  }

  const targetUrl = resolveSafeProbeUrl(options.baseUrl, options.path);
  const requestFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;

  return new Promise<PayloadProbeResult>((resolve, reject) => {
    let settled = false;
    let stopWriting = false;
    let writingStarted = false;
    let responseReceived = false;
    let activeRes: IncomingMessage | undefined;
    let pendingWriteErrorTimer: NodeJS.Timeout | undefined;
    let continueFallbackTimer: NodeJS.Timeout | undefined;
    let overallTimer: NodeJS.Timeout | undefined;
    let sent = 0;

    const cleanup = (): void => {
      if (pendingWriteErrorTimer !== undefined) {
        clearTimeout(pendingWriteErrorTimer);
        pendingWriteErrorTimer = undefined;
      }
      if (continueFallbackTimer !== undefined) {
        clearTimeout(continueFallbackTimer);
        continueFallbackTimer = undefined;
      }
      if (overallTimer !== undefined) {
        clearTimeout(overallTimer);
        overallTimer = undefined;
      }
      options.signal?.removeEventListener('abort', onSignalAbort);
      req.removeListener('continue', startWriting);
      req.removeListener('drain', writeNextChunk);
    };

    const finishError = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      stopWriting = true;
      cleanup();
      activeRes?.destroy();
      req.destroy();
      if (req.socket !== null && !req.socket.destroyed) {
        req.socket.destroy();
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishSuccess = (result: PayloadProbeResult, res?: IncomingMessage): void => {
      if (settled) {
        return;
      }
      settled = true;
      stopWriting = true;
      cleanup();
      (res ?? activeRes)?.destroy();
      req.destroy();
      resolve(result);
    };

    const onSignalAbort = (): void => {
      finishError(createAbortError(options.signal, 'Oversized payload request aborted.'));
    };

    const req = requestFn(
      targetUrl,
      {
        method: options.method,
        agent: false,
        headers: {
          'content-type': 'text/plain',
          'content-length': String(options.payloadBytes),
          expect: '100-continue',
          connection: 'close',
        },
      },
      (res: IncomingMessage) => {
        activeRes = res;
        if (settled) {
          res.destroy();
          return;
        }
        responseReceived = true;
        stopWriting = true;
        if (continueFallbackTimer !== undefined) {
          clearTimeout(continueFallbackTimer);
          continueFallbackTimer = undefined;
        }

        const previewChunks: Buffer[] = [];
        let previewBytes = 0;
        // Captured once, when the response head arrives: later writes are stopped, so this cannot change.
        const bodyFullySent = sent >= options.payloadBytes;
        const toResult = (status: number): PayloadProbeResult => ({
          status,
          bodyPreview: Buffer.concat(previewChunks).toString('utf8'),
          bodyFullySent,
        });

        res.on('data', (chunk: Buffer) => {
          if (settled) {
            return;
          }
          const remaining = MAX_RESPONSE_PREVIEW_BYTES - previewBytes;
          if (remaining > 0) {
            const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
            previewChunks.push(slice);
            previewBytes += slice.byteLength;
          }
          // Stop reading immediately once the bounded preview cap is reached (avoids draining
          // a 5 MB echoed response body over the socket).
          if (previewBytes >= MAX_RESPONSE_PREVIEW_BYTES) {
            finishSuccess(toResult(res.statusCode ?? 0), res);
          }
        });

        res.on('end', () => {
          finishSuccess(toResult(res.statusCode ?? 0), res);
        });

        res.on('close', () => {
          finishSuccess(toResult(res.statusCode ?? 0), res);
        });

        res.on('error', (resError: NodeJS.ErrnoException) => {
          if (
            res.statusCode !== undefined &&
            res.statusCode > 0 &&
            (resError.code === 'ECONNRESET' || resError.code === 'EPIPE')
          ) {
            finishSuccess(toResult(res.statusCode), res);
            return;
          }
          finishError(resError);
        });
      },
    );

    const onTimeout = (): void => {
      finishError(new Error(`Oversized payload request timed out after ${options.timeoutMs}ms`));
    };

    // Enforce both socket inactivity timeout AND overall wall-clock deadline so slow-trickling
    // servers cannot stall the probe past timeoutMs.
    req.setTimeout(options.timeoutMs, onTimeout);
    overallTimer = setTimeout(onTimeout, options.timeoutMs);
    overallTimer.unref();

    req.on('error', (reqError: NodeJS.ErrnoException) => {
      if (settled) {
        return;
      }
      if (reqError.code === 'EPIPE' || reqError.code === 'ECONNRESET') {
        stopWriting = true;
        if (responseReceived) {
          return;
        }
        // An early 413/400 response may already be buffered on the socket when the server
        // closes the upload stream; allow one brief tick for the response parser before failing.
        if (pendingWriteErrorTimer === undefined) {
          pendingWriteErrorTimer = setTimeout(() => {
            if (!responseReceived) {
              finishError(reqError);
            }
          }, WRITE_ERROR_GRACE_MS);
          pendingWriteErrorTimer.unref();
        }
        return;
      }
      finishError(reqError);
    });

    const writeNextChunk = (): void => {
      if (stopWriting || settled) {
        return;
      }
      if (sent >= options.payloadBytes) {
        req.end();
        return;
      }

      const remaining = options.payloadBytes - sent;
      const chunk =
        remaining >= CHUNK_BYTES ? SHARED_PAYLOAD_CHUNK : SHARED_PAYLOAD_CHUNK.subarray(0, remaining);
      sent += chunk.byteLength;
      const canContinue = req.write(chunk);

      if (sent >= options.payloadBytes) {
        req.end();
        return;
      }

      if (canContinue) {
        setImmediate(writeNextChunk);
      } else {
        req.once('drain', writeNextChunk);
      }
    };

    const startWriting = (): void => {
      if (writingStarted || stopWriting || settled) {
        return;
      }
      writingStarted = true;
      if (continueFallbackTimer !== undefined) {
        clearTimeout(continueFallbackTimer);
        continueFallbackTimer = undefined;
      }
      setImmediate(writeNextChunk);
    };

    req.once('continue', startWriting);
    options.signal?.addEventListener('abort', onSignalAbort, { once: true });

    // Per RFC 9110 §10.1.1, clients sending `Expect: 100-continue` must not wait indefinitely
    // if a server/proxy omits `100 Continue`; proceed with streaming after a brief grace window.
    continueFallbackTimer = setTimeout(
      startWriting,
      Math.min(CONTINUE_FALLBACK_DELAY_MS, Math.max(50, Math.floor(options.timeoutMs / 4))),
    );
    continueFallbackTimer.unref();
  });
}

/** Creates the unbounded payload size check with configurable payload size and timeout. */
export function createUnboundedPayloadSizeCheck(
  options: UnboundedPayloadSizeOptions = {},
): CheckPlugin {
  const payloadBytes = options.payloadBytes ?? DEFAULT_PAYLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!Number.isSafeInteger(payloadBytes) || payloadBytes < 1) {
    throw new RangeError(
      `payloadBytes must be a positive integer, received ${String(payloadBytes)}.`,
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, received ${String(timeoutMs)}.`);
  }

  return {
    id: CHECK_ID,
    name: 'Unbounded Request Payload Size',
    category: 'chaos',
    requiresServer: true,
    needsApiRoutes: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets: Array<{ readonly method: string; readonly urlPath: string }> = [];
      const seen = new Set<string>();

      for (const route of ctx.discovery.apiRoutes) {
        if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes) || !isUploadLikeRoute(route.urlPath)) {
          continue;
        }
        const materialized = materializeRoutePath(route.urlPath);
        for (const method of collectUploadMethods(route)) {
          const key = `${method} ${materialized}`;
          if (!seen.has(key)) {
            seen.add(key);
            targets.push({ method, urlPath: materialized });
          }
        }
      }

      if (targets.length === 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No upload, import, or ingest API routes discovered to payload-test.',
          evidence: 'Zero discovered mutable API routes matched upload/import/file/ingest keywords.',
          durationMs: elapsedMs(startedAt),
        };
      }

      const findings: string[] = [];
      const earlyAnswers: string[] = [];
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];
      const sizeLabel = formatMegabytes(payloadBytes);

      for (const target of targets) {
        throwIfAborted(ctx.signal, 'Unbounded payload size check aborted.');
        const safeTarget = `${target.method} ${sanitizeForTerminal(target.urlPath)}`;
        try {
          const result = await sendOversizedPayload({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: target.method,
            payloadBytes,
            timeoutMs,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          throwIfAborted(ctx.signal, 'Unbounded payload size check aborted.');

          if (result.status >= 200 && result.status < 300 && !result.bodyFullySent) {
            // The server answered before the whole body was sent, so it never buffered or accepted it.
            earlyAnswers.push(
              `${safeTarget} answered HTTP ${result.status} before the whole ${sizeLabel} body was sent (not counted as accepted)`,
            );
          } else if (result.status >= 200 && result.status < 300) {
            findings.push(
              `${safeTarget} accepted a ${sizeLabel} payload with HTTP ${result.status} (exceeds Vercel 4.5 MB limit with no app-level size guard)`,
            );
            affectedTargets.push(safeTarget);
          } else if (result.status >= 500) {
            findings.push(
              `${safeTarget} crashed with HTTP ${result.status} on a ${sizeLabel} payload`,
            );
            affectedTargets.push(safeTarget);
          } else if (!SAFE_REJECTION_STATUSES.has(result.status)) {
            findings.push(
              `${safeTarget} returned unexpected HTTP ${result.status} on a ${sizeLabel} payload`,
            );
            affectedTargets.push(safeTarget);
          }
        } catch (error: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`${safeTarget}: ${sanitizeForTerminal(detail)}`);
        }
      }

      if (findings.length > 0) {
        const evidence =
          probeErrors.length > 0
            ? `${findings.join('; ')}; Probe errors: ${probeErrors.join('; ')}`
            : findings.join('; ');
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `${findings.length} route(s) accepted or crashed on an oversized ${sizeLabel} request body.`,
          evidence,
          affectedTarget: affectedTargets.join(', '),
          fixHint:
            'Check Content-Length and enforce a streaming byte limit before buffering request bodies, returning HTTP 413 Payload Too Large when limits are exceeded (Vercel Functions cap bodies at 4.5 MB).',
          durationMs: elapsedMs(startedAt),
        };
      }

      if (probeErrors.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Payload size probe encountered errors on ${probeErrors.length} route(s).`,
          evidence: probeErrors.join('; '),
          fixHint: 'Verify the server handles oversized streams cleanly without dropping connections.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary:
          earlyAnswers.length > 0
            ? `${targets.length - earlyAnswers.length} of ${targets.length} upload/ingest route(s) rejected an oversized ${sizeLabel} payload safely; ${earlyAnswers.length} answered before the whole body was sent, so they were not fully exercised.`
            : `All ${targets.length} upload/ingest route(s) rejected an oversized ${sizeLabel} payload safely.`,
        evidence: `Tested ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')} with ${sizeLabel}.${earlyAnswers.length > 0 ? ` Early answers: ${earlyAnswers.join('; ')}.` : ''}`,
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const unboundedPayloadSizeCheck: CheckPlugin = createUnboundedPayloadSizeCheck();
