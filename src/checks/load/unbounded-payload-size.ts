import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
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

const PAYLOAD_ROUTE_SEGMENT_RE =
  /(?:^|[-_])(?:upload|uploads|import|file|files|media|attachment|attachments|payload|ingest)(?:$|[-_])/i;

const MUTATION_METHODS = ['POST', 'PUT', 'PATCH'] as const;
const ACCEPTED_REJECTION_STATUSES = new Set([400, 401, 403, 413, 415, 422]);

export interface UnboundedPayloadSizeOptions {
  readonly payloadBytes?: number;
  readonly timeoutMs?: number;
}

interface PayloadProbeResult {
  readonly status: number;
  readonly bodyPreview: string;
}

function isUploadLikeRoute(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => PAYLOAD_ROUTE_SEGMENT_RE.test(segment.toLowerCase()));
}

function pickUploadMethod(route: DiscoveredApiRoute): string | undefined {
  if (route.router === 'pages') {
    return 'POST';
  }
  for (const method of MUTATION_METHODS) {
    if (route.methods.includes(method)) {
      return method;
    }
  }
  return undefined;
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
}): Promise<PayloadProbeResult> {
  const targetUrl = resolveSafeProbeUrl(options.baseUrl, options.path);
  const requestFn = targetUrl.protocol === 'https:' ? httpsRequest : httpRequest;
  const fullChunk = Buffer.alloc(CHUNK_BYTES, 0x61);

  return new Promise<PayloadProbeResult>((resolve, reject) => {
    let settled = false;
    let stopWriting = false;
    let responseReceived = false;
    let pendingWriteErrorTimer: NodeJS.Timeout | undefined;

    const clearWriteErrorTimer = (): void => {
      if (pendingWriteErrorTimer !== undefined) {
        clearTimeout(pendingWriteErrorTimer);
        pendingWriteErrorTimer = undefined;
      }
    };

    const finishError = (err: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      stopWriting = true;
      clearWriteErrorTimer();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const finishSuccess = (result: PayloadProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      stopWriting = true;
      clearWriteErrorTimer();
      resolve(result);
    };

    const req = requestFn(
      targetUrl,
      {
        method: options.method,
        headers: {
          'content-type': 'text/plain',
          'content-length': String(options.payloadBytes),
          expect: '100-continue',
          connection: 'close',
        },
      },
      (res: IncomingMessage) => {
        responseReceived = true;
        stopWriting = true;
        const previewChunks: Buffer[] = [];
        let previewBytes = 0;

        res.on('data', (chunk: Buffer) => {
          if (previewBytes >= MAX_RESPONSE_PREVIEW_BYTES) {
            return;
          }
          const remaining = MAX_RESPONSE_PREVIEW_BYTES - previewBytes;
          const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
          previewChunks.push(slice);
          previewBytes += slice.byteLength;
        });

        res.on('end', () => {
          finishSuccess({
            status: res.statusCode ?? 0,
            bodyPreview: Buffer.concat(previewChunks).toString('utf8'),
          });
        });

        res.on('close', () => {
          finishSuccess({
            status: res.statusCode ?? 0,
            bodyPreview: Buffer.concat(previewChunks).toString('utf8'),
          });
        });

        res.on('error', (resError: NodeJS.ErrnoException) => {
          if (
            res.statusCode !== undefined &&
            res.statusCode > 0 &&
            (resError.code === 'ECONNRESET' || resError.code === 'EPIPE')
          ) {
            finishSuccess({
              status: res.statusCode,
              bodyPreview: Buffer.concat(previewChunks).toString('utf8'),
            });
            return;
          }
          finishError(resError);
        });
      },
    );

    req.setTimeout(options.timeoutMs, () => {
      const timeoutErr = new Error(
        `Oversized payload request timed out after ${options.timeoutMs}ms`,
      );
      req.destroy(timeoutErr);
      finishError(timeoutErr);
    });

    req.on('error', (reqError: NodeJS.ErrnoException) => {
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
          }, 25);
        }
        return;
      }
      finishError(reqError);
    });

    let sent = 0;
    const writeNextChunk = (): void => {
      if (stopWriting || settled) {
        return;
      }
      if (sent >= options.payloadBytes) {
        req.end();
        return;
      }

      const remaining = options.payloadBytes - sent;
      const chunk = remaining >= CHUNK_BYTES ? fullChunk : fullChunk.subarray(0, remaining);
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

    req.once('continue', () => {
      if (!stopWriting && !settled) {
        setImmediate(writeNextChunk);
      }
    });
  });
}

/** Creates the unbounded payload size check with configurable payload size and timeout. */
export function createUnboundedPayloadSizeCheck(
  options: UnboundedPayloadSizeOptions = {},
): CheckPlugin {
  const payloadBytes = options.payloadBytes ?? DEFAULT_PAYLOAD_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    id: CHECK_ID,
    name: 'Unbounded Request Payload Size',
    category: 'chaos',
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets: Array<{ readonly method: string; readonly urlPath: string }> = [];
      const seen = new Set<string>();

      for (const route of ctx.discovery.apiRoutes) {
        if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
          continue;
        }
        const method = pickUploadMethod(route);
        if (method === undefined || !isUploadLikeRoute(route.urlPath)) {
          continue;
        }
        const materialized = materializeRoutePath(route.urlPath);
        const key = `${method} ${materialized}`;
        if (!seen.has(key)) {
          seen.add(key);
          targets.push({ method, urlPath: materialized });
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
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];
      const sizeLabel = formatMegabytes(payloadBytes);

      for (const target of targets) {
        try {
          const result = await sendOversizedPayload({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: target.method,
            payloadBytes,
            timeoutMs,
          });

          if (result.status >= 200 && result.status < 300) {
            findings.push(
              `${target.method} ${target.urlPath} accepted a ${sizeLabel} payload with HTTP ${result.status} (exceeds Vercel 4.5 MB limit with no app-level size guard)`,
            );
            affectedTargets.push(`${target.method} ${target.urlPath}`);
          } else if (result.status >= 500) {
            findings.push(
              `${target.method} ${target.urlPath} crashed with HTTP ${result.status} on a ${sizeLabel} payload`,
            );
            affectedTargets.push(`${target.method} ${target.urlPath}`);
          } else if (!ACCEPTED_REJECTION_STATUSES.has(result.status)) {
            findings.push(
              `${target.method} ${target.urlPath} returned unexpected HTTP ${result.status} on a ${sizeLabel} payload`,
            );
            affectedTargets.push(`${target.method} ${target.urlPath}`);
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`${target.method} ${target.urlPath}: ${sanitizeForTerminal(detail)}`);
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
        summary: `All ${targets.length} upload/ingest route(s) rejected an oversized ${sizeLabel} payload safely.`,
        evidence: `Tested ${targets.map((t) => `${t.method} ${t.urlPath}`).join(', ')} with ${sizeLabel}.`,
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const unboundedPayloadSizeCheck: CheckPlugin = createUnboundedPayloadSizeCheck();
