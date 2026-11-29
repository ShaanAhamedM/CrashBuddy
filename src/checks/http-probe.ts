import { sanitizeForTerminal } from '../core/terminal-text.js';
import type { CheckContext, CheckResult } from '../types/check.js';

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  'metadata.google.internal',
  'metadata.goog',
  'fd00:ec2::254',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '::ffff:169.254.170.2',
  '::ffff:a9fe:aa02',
]);
const URL_USERINFO_RE = /\b(https?:\/\/)([^/\s"'@]+)@/gi;
const URL_QUERY_RE = /([?&])([^=&\s"'#]+)=([^&\s"'#]+)/g;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function scrubUrlForError(rawUrl: string): string {
  const scrubbed = rawUrl
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(URL_QUERY_RE, (_match, sep: string, key: string) => `${sep}${key}=[REDACTED]`);
  const hashIdx = scrubbed.indexOf('#');
  const withoutFrag = hashIdx >= 0 ? `${scrubbed.slice(0, hashIdx)}#[REDACTED]` : scrubbed;
  return sanitizeForTerminal(withoutFrag);
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase().replace(/\.+$/, '');
  if (lower.startsWith('[') && lower.endsWith(']')) {
    return lower.slice(1, -1);
  }
  return lower;
}

export interface HttpProbeRequest {
  readonly baseUrl: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly signal?: AbortSignal;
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

/** Validates that a URL string is a well-formed http:// or https:// URL without embedded credentials or metadata SSRF hosts. */
export function parseHttpBaseUrl(rawUrl: string): URL {
  if (hasControlChar(rawUrl)) {
    throw new Error(`Invalid base URL "${scrubUrlForError(rawUrl)}": control characters are not allowed.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (error: unknown) {
    throw new Error(`Invalid base URL "${scrubUrlForError(rawUrl)}".`, { cause: error });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported protocol "${sanitizeForTerminal(parsed.protocol)}" in base URL "${scrubUrlForError(rawUrl)}"; only http: and https: are allowed.`,
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(
      'Base URL must not embed credentials (user:pass@); pass auth headers via --auth-config or --user-a-header instead.',
    );
  }

  const normalizedHost = normalizeHostname(parsed.hostname);
  if (normalizedHost === '') {
    throw new Error(`Invalid base URL "${scrubUrlForError(rawUrl)}": missing hostname.`);
  }
  if (BLOCKED_METADATA_HOSTS.has(normalizedHost)) {
    throw new Error(
      `Refusing blocked cloud metadata host "${sanitizeForTerminal(normalizedHost)}" in base URL.`,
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

  if (hasControlChar(path) || path.includes('\\')) {
    throw new Error(`Refusing unsafe probe path "${scrubUrlForError(path)}".`);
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

  if (req.signal?.aborted === true) {
    const reason: unknown = req.signal.reason;
    throw reason instanceof Error
      ? reason
      : new Error(typeof reason === 'string' && reason.trim() !== '' ? reason : 'HTTP probe aborted.');
  }

  const startedAt = performance.now();
  const controller = new AbortController();
  const onCallerAbort = (): void => {
    const reason: unknown = req.signal?.reason;
    controller.abort(
      reason instanceof Error
        ? reason
        : new Error(typeof reason === 'string' && reason.trim() !== '' ? reason : 'HTTP probe aborted.'),
    );
  };
  req.signal?.addEventListener('abort', onCallerAbort, { once: true });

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
    req.signal?.removeEventListener('abort', onCallerAbort);
  }
}
