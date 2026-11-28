import { sanitizeForTerminal } from '../core/terminal-text.js';
import type { CheckContext, CheckResult } from '../types/check.js';

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const UNSAFE_PATH_CHARS_RE = /[\r\n\0\\]/;

export interface HttpProbeRequest {
  readonly baseUrl: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export interface HttpProbeResponse {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly bodyTruncated: boolean;
  readonly durationMs: number;
}

export type LocalUrlRequirement =
  | { readonly ok: true; readonly localUrl: string }
  | { readonly ok: false; readonly skippedResult: CheckResult };

/** Returns whole elapsed milliseconds since startedAt. */
export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** Validates that a URL string is a well-formed http:// or https:// URL. */
export function parseHttpBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error: unknown) {
    throw new Error(`Invalid base URL "${sanitizeForTerminal(rawUrl)}".`, { cause: error });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported protocol "${sanitizeForTerminal(parsed.protocol)}" in base URL "${sanitizeForTerminal(rawUrl)}"; only http: and https: are allowed.`,
    );
  }

  return parsed;
}

/**
 * Safely joins a probe path onto an http(s) base URL, preserving any basePath prefix
 * while blocking protocol-relative redirects, scheme overrides, path traversal out of
 * basePath, and cross-origin SSRF targets.
 */
export function resolveSafeProbeUrl(baseUrl: string, path: string): URL {
  const base = parseHttpBaseUrl(baseUrl);

  if (UNSAFE_PATH_CHARS_RE.test(path)) {
    throw new Error(`Refusing unsafe probe path "${sanitizeForTerminal(path)}".`);
  }
  if (path.startsWith('//') || SCHEME_PREFIX_RE.test(path)) {
    throw new Error(
      `Refusing cross-origin or scheme-bearing probe path "${sanitizeForTerminal(path)}" from base "${base.origin}".`,
    );
  }

  const basePrefix = base.pathname.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const targetUrl = new URL(`${basePrefix}${normalizedPath}`, base.origin);

  if (!ALLOWED_PROTOCOLS.has(targetUrl.protocol) || targetUrl.origin !== base.origin) {
    throw new Error(
      `Refusing cross-origin probe to "${sanitizeForTerminal(targetUrl.href)}" from base "${base.origin}".`,
    );
  }

  if (
    basePrefix !== '' &&
    targetUrl.pathname !== basePrefix &&
    !targetUrl.pathname.startsWith(`${basePrefix}/`)
  ) {
    throw new Error(
      `Refusing probe path "${sanitizeForTerminal(path)}" that escapes base path "${sanitizeForTerminal(basePrefix)}".`,
    );
  }

  return targetUrl;
}

/** Materializes Next.js dynamic route segments into safe, concrete probe paths. */
export function materializeRoutePath(urlPath: string): string {
  const replaced = urlPath
    .replace(/\[\[\.\.\.[^\]]+\]\]/g, '')
    .replace(/\[\.\.\.[^\]]+\]/g, 'test')
    .replace(/\[[^\]]+\]/g, '1')
    .replace(/\/{2,}/g, '/');

  if (replaced === '' || replaced === '/') {
    return '/';
  }
  const withLeadingSlash = replaced.startsWith('/') ? replaced : `/${replaced}`;
  if (withLeadingSlash.length > 1 && withLeadingSlash.endsWith('/')) {
    return withLeadingSlash.slice(0, -1);
  }
  return withLeadingSlash;
}

/**
 * Validates that ctx.localUrl is present and uses http(s). Returns an info skipped
 * CheckResult when absent, or a high-severity failure result when malformed.
 */
export function requireLocalUrl(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): LocalUrlRequirement {
  const trimmed = ctx.localUrl?.trim();
  if (trimmed === undefined || trimmed === '') {
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped runtime check (no active server URL).',
        evidence: 'Run without --no-server or pass --url <url> to enable active HTTP probes.',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  try {
    parseHttpBaseUrl(trimmed);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: false,
        severity: 'high',
        summary: 'Invalid server URL provided for runtime HTTP probes.',
        evidence: sanitizeForTerminal(detail),
        fixHint: 'Provide a valid http:// or https:// URL via --url.',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  return { ok: true, localUrl: trimmed };
}

function collectLowercaseHeaders(headers: Headers): Record<string, string> {
  const collected: Record<string, string> = {};
  headers.forEach((value, key) => {
    collected[key.toLowerCase()] = value;
  });
  return collected;
}

function buildProbeHeaders(
  callerHeaders: Readonly<Record<string, string>> | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasConnectionHeader = false;

  if (callerHeaders !== undefined) {
    for (const [key, value] of Object.entries(callerHeaders)) {
      if (key.toLowerCase() === 'connection') {
        hasConnectionHeader = true;
      }
      headers[key] = value;
    }
  }

  // Default to non-keep-alive connections so probes never leave idle sockets pooled
  // against a local test server waiting to shut down.
  if (!hasConnectionHeader) {
    headers['connection'] = 'close';
  }

  return headers;
}

async function cancelReaderSafely(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  reason: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await reader.cancel(reason);
  } catch (cancelError: unknown) {
    if (!signal.aborted) {
      throw new Error(`Failed to cancel truncated response stream: ${String(cancelError)}`, {
        cause: cancelError,
      });
    }
  }
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (body === null) {
    return { text: '', truncated: false };
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength === 0) {
        continue;
      }

      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          totalBytes += remaining;
        }
        truncated = true;
        await cancelReaderSafely(reader, 'Response exceeded CrashTest probe body cap', signal);
        break;
      }

      chunks.push(Buffer.from(value));
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return {
    text: Buffer.concat(chunks).toString('utf8'),
    truncated,
  };
}

/** Executes a single same-origin HTTP probe with manual redirects, strict timeout, and bounded body read. */
export async function probeHttp(req: HttpProbeRequest): Promise<HttpProbeResponse> {
  const targetUrl = resolveSafeProbeUrl(req.baseUrl, req.path);

  const timeoutMs = req.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, received ${String(timeoutMs)}.`);
  }

  const maxBodyBytes = req.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError(
      `maxBodyBytes must be a non-negative safe integer, received ${String(maxBodyBytes)}.`,
    );
  }

  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`HTTP probe timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();

  try {
    const response = await fetch(targetUrl, {
      method: req.method ?? 'GET',
      redirect: 'manual',
      headers: buildProbeHeaders(req.headers),
      ...(req.body !== undefined ? { body: req.body } : {}),
      signal: controller.signal,
    });

    const { text, truncated } = await readBoundedBody(
      response.body,
      maxBodyBytes,
      controller.signal,
    );

    return {
      url: targetUrl.toString(),
      status: response.status,
      headers: collectLowercaseHeaders(response.headers),
      bodyText: text,
      bodyTruncated: truncated,
      durationMs: elapsedMs(startedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}
