import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { hasControlChar } from '../core/text-guards.js';
import { FAKE_AI_HOST_ENV } from '../services/fake-ai.js';
import type { CageChaosMode, CageControlState, CageTelemetryRecord } from '../types/cage.js';

export type TelemetryEmitter = (record: CageTelemetryRecord) => void;

export interface NodeHttpLikeModule {
  request: typeof import('node:http').request;
  get: typeof import('node:http').get;
}

const DEFAULT_CHAOS_DELAY_MS = 4_500;
const LOOPBACK_IPV4_MAPPED_RE = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseChaosMode(value: unknown): CageChaosMode | undefined {
  if (
    value === 'passthrough' ||
    value === 'delay' ||
    value === 'status-503' ||
    value === 'status-429'
  ) {
    return value;
  }
  return undefined;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  return (
    typeof value === 'object' &&
    value !== null &&
    'aborted' in value &&
    typeof value.aborted === 'boolean' &&
    'addEventListener' in value &&
    typeof value.addEventListener === 'function' &&
    'removeEventListener' in value &&
    typeof value.removeEventListener === 'function'
  );
}

function isResponseCallback(value: unknown): value is (res: IncomingMessage) => void {
  return typeof value === 'function';
}

function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function stripControlChars(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x1f && code !== 0x7f) {
      out += value.charAt(i);
    }
  }
  return out;
}

function stripQueryAndFragment(rawPath: string): string {
  const qIdx = rawPath.indexOf('?');
  const hIdx = rawPath.indexOf('#');
  let cutIdx = rawPath.length;
  if (qIdx >= 0 && qIdx < cutIdx) {
    cutIdx = qIdx;
  }
  if (hIdx >= 0 && hIdx < cutIdx) {
    cutIdx = hIdx;
  }
  const cleaned = stripControlChars(rawPath.slice(0, cutIdx));
  return cleaned === '' ? '/' : cleaned;
}

function stripUserinfoFromHost(rawHost: string): string {
  const atIdx = rawHost.lastIndexOf('@');
  const withoutUserinfo = atIdx >= 0 ? rawHost.slice(atIdx + 1) : rawHost;
  return stripControlChars(withoutUserinfo).trim();
}

/**
 * True for the AI stand-in CrashBuddy points the app at. It runs on this machine, but for the app
 * it replaces a real outside service, so its calls are tracked and broken like any outside call.
 */
export function isFakeAiHost(hostWithPort: string): boolean {
  const fakeHost = process.env[FAKE_AI_HOST_ENV];
  return fakeHost !== undefined && fakeHost !== '' && hostWithPort.toLowerCase() === fakeHost;
}

/** Returns true strictly for loopback/local-bind hosts so local Next.js requests are never intercepted. */
export function isCageLoopbackHost(rawHost: string): boolean {
  const sanitized = stripUserinfoFromHost(rawHost).toLowerCase().replace(/\.+$/, '');
  if (sanitized === '') {
    return false;
  }

  let hostname = sanitized;
  if (sanitized.startsWith('[')) {
    const closeIdx = sanitized.indexOf(']');
    if (closeIdx < 0) {
      return false;
    }
    hostname = sanitized.slice(1, closeIdx);
  } else {
    const firstColon = sanitized.indexOf(':');
    const lastColon = sanitized.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      hostname = sanitized.slice(0, firstColon);
    }
  }

  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return true;
  }
  if (isIPv4(hostname)) {
    return hostname.startsWith('127.') || hostname === '0.0.0.0';
  }
  if (isIPv6(hostname)) {
    try {
      const canonical = new URL(`http://[${hostname}]/`).hostname.toLowerCase();
      return (
        canonical === '[::1]' ||
        canonical === '[::]' ||
        LOOPBACK_IPV4_MAPPED_RE.test(canonical)
      );
    } catch (error: unknown) {
      if (error instanceof TypeError) {
        return false;
      }
      throw error;
    }
  }
  return false;
}

function createAbortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const message =
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'The operation was aborted.';
  if (typeof DOMException === 'function') {
    return new DOMException(message, 'AbortError');
  }
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  if (error instanceof Error) {
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      return true;
    }
    const code = getErrnoCode(error);
    if (code === 'ABORT_ERR' || code === 'ERR_ABORTED') {
      return true;
    }
  }
  return false;
}

function createSyntheticChaosResponse(status: 429 | 503): Response {
  const body =
    status === 503
      ? JSON.stringify({ error: 'CrashBuddy injected synthetic upstream 503 Service Unavailable' })
      : JSON.stringify({ error: 'CrashBuddy injected synthetic upstream 429 Too Many Requests' });
  return new Response(body, {
    status,
    statusText: status === 503 ? 'Service Unavailable' : 'Too Many Requests',
    headers: {
      'content-type': 'application/json',
      'x-crashbuddy-chaos': `status-${status}`,
    },
  });
}

function sleepWithAbort(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(createAbortError(signal));
  }
  if (delayMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(createAbortError(signal));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, delayMs);
    timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Builds a nanosecond-precision `(mtimeNs, ctimeNs, ino, size)` cached control file reader using
 * unwrapped `statSync` and `readFileSync` so rapid back-to-back chaos transitions never return stale state.
 */
export function createControlStateReader(
  controlPath: string | undefined,
  statSyncFn: typeof import('node:fs').statSync,
  readFileSyncFn: typeof import('node:fs').readFileSync,
): () => CageControlState {
  let cachedMtimeNs = -1n;
  let cachedCtimeNs = -1n;
  let cachedIno = -1n;
  let cachedSize = -1n;
  let cachedState: CageControlState = { mode: 'passthrough' };
  let reportedUnexpectedError = false;

  return (): CageControlState => {
    if (controlPath === undefined || controlPath === '') {
      return cachedState;
    }

    try {
      const stats = statSyncFn(controlPath, { bigint: true });
      if (
        stats.mtimeNs === cachedMtimeNs &&
        stats.ctimeNs === cachedCtimeNs &&
        stats.ino === cachedIno &&
        stats.size === cachedSize
      ) {
        return cachedState;
      }

      const raw = readFileSyncFn(controlPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed)) {
        const mode = parseChaosMode(parsed['mode']);
        if (mode !== undefined) {
          const rawDelay = parsed['delayMs'];
          const nextState: CageControlState =
            typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay >= 0
              ? { mode, delayMs: rawDelay }
              : { mode };
          cachedMtimeNs = stats.mtimeNs;
          cachedCtimeNs = stats.ctimeNs;
          cachedIno = stats.ino;
          cachedSize = stats.size;
          cachedState = nextState;
          return cachedState;
        }
      }
      return { mode: 'passthrough' };
    } catch (readError: unknown) {
      const code = getErrnoCode(readError);
      // Missing/transiently replaced control file or partial JSON read falls back cleanly to passthrough.
      if (
        readError instanceof SyntaxError ||
        code === 'ENOENT' ||
        code === 'ENOTDIR' ||
        code === 'EBUSY' ||
        code === 'EPERM' ||
        code === 'EAGAIN'
      ) {
        return { mode: 'passthrough' };
      }
      if (!reportedUnexpectedError) {
        reportedUnexpectedError = true;
        const msg = readError instanceof Error ? readError.message : String(readError);
        process.stderr.write(`CrashBuddy cage control read warning: ${msg}\n`);
      }
      return { mode: 'passthrough' };
    }
  };
}

function extractFetchUrl(input: Parameters<typeof fetch>[0]): string | undefined {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.url;
  }
  return undefined;
}

function extractFetchMethod(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): string {
  if (init?.method !== undefined) {
    return stripControlChars(init.method).toUpperCase() || 'GET';
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return stripControlChars(input.method).toUpperCase() || 'GET';
  }
  return 'GET';
}

function extractFetchSignal(
  input: Parameters<typeof fetch>[0],
  init: Parameters<typeof fetch>[1],
): AbortSignal | undefined {
  if (init?.signal !== undefined && init.signal !== null) {
    return init.signal;
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.signal;
  }
  return undefined;
}

function parseHttpTarget(rawUrl: string): { readonly host: string; readonly path: string } | undefined {
  if (hasControlChar(rawUrl)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (urlError: unknown) {
    if (urlError instanceof TypeError) {
      return undefined;
    }
    throw urlError;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (isCageLoopbackHost(parsed.hostname) && !isFakeAiHost(parsed.host)) {
    return undefined;
  }

  return {
    host: stripUserinfoFromHost(parsed.host).toLowerCase(),
    path: stripQueryAndFragment(parsed.pathname || '/'),
  };
}

/** Patches `globalThis.fetch` with non-loopback telemetry & chaos mode injection. */
export function patchGlobalFetch(
  rawFetch: typeof globalThis.fetch,
  readControlState: () => CageControlState,
  emitTelemetry: TelemetryEmitter,
): void {
  globalThis.fetch = async function crashbuddyCageFetch(
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    const rawUrl = extractFetchUrl(input);
    const target = rawUrl !== undefined ? parseHttpTarget(rawUrl) : undefined;
    if (target === undefined) {
      return rawFetch(input, init);
    }

    const method = extractFetchMethod(input, init);
    const signal = extractFetchSignal(input, init);
    const control = readControlState();
    const chaosMode = control.mode;
    const startedAt = performance.now();
    const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));

    if (chaosMode === 'status-503' || chaosMode === 'status-429') {
      if (signal?.aborted === true) {
        emitTelemetry({
          type: 'outbound',
          ts: Date.now(),
          method,
          host: target.host,
          path: target.path,
          chaosMode,
          aborted: true,
          durationMs: elapsed(),
          status: null,
        });
        throw createAbortError(signal);
      }

      const syntheticStatus = chaosMode === 'status-503' ? 503 : 429;
      emitTelemetry({
        type: 'outbound',
        ts: Date.now(),
        method,
        host: target.host,
        path: target.path,
        chaosMode,
        aborted: false,
        durationMs: elapsed(),
        status: syntheticStatus,
      });
      return createSyntheticChaosResponse(syntheticStatus);
    }

    if (chaosMode === 'delay') {
      try {
        await sleepWithAbort(control.delayMs ?? DEFAULT_CHAOS_DELAY_MS, signal);
      } catch (delayAbortError: unknown) {
        emitTelemetry({
          type: 'outbound',
          ts: Date.now(),
          method,
          host: target.host,
          path: target.path,
          chaosMode,
          aborted: true,
          durationMs: elapsed(),
          status: null,
        });
        throw delayAbortError;
      }
    }

    try {
      const response = await rawFetch(input, init);
      emitTelemetry({
        type: 'outbound',
        ts: Date.now(),
        method,
        host: target.host,
        path: target.path,
        chaosMode,
        aborted: false,
        durationMs: elapsed(),
        status: response.status,
      });
      return response;
    } catch (fetchError: unknown) {
      emitTelemetry({
        type: 'outbound',
        ts: Date.now(),
        method,
        host: target.host,
        path: target.path,
        chaosMode,
        aborted: isAbortError(fetchError, signal),
        durationMs: elapsed(),
        status: null,
      });
      throw fetchError;
    }
  };
}

interface ParsedNodeRequestTarget {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

function formatHostForTelemetry(rawHostname: string, portValue: unknown): string {
  const cleaned = stripUserinfoFromHost(rawHostname).toLowerCase();
  const portStr =
    typeof portValue === 'number' && Number.isFinite(portValue) && portValue > 0
      ? String(portValue)
      : typeof portValue === 'string' && /^\d+$/.test(portValue.trim())
        ? portValue.trim()
        : undefined;

  if (cleaned.startsWith('[')) {
    if (cleaned.includes(']:')) {
      return cleaned;
    }
    return portStr !== undefined ? `${cleaned}:${portStr}` : cleaned;
  }
  if (isIPv6(cleaned)) {
    return portStr !== undefined ? `[${cleaned}]:${portStr}` : `[${cleaned}]`;
  }
  if (portStr !== undefined && !cleaned.includes(':')) {
    return `${cleaned}:${portStr}`;
  }
  return cleaned;
}

function normalizeNodeRequestOptions(
  defaultProtocol: 'http:' | 'https:',
  args: readonly unknown[],
): ParsedNodeRequestTarget | undefined {
  let rawUrl: string | undefined;
  let optionsObj: Record<string, unknown> | undefined;

  if (typeof args[0] === 'string') {
    rawUrl = args[0];
    if (isRecord(args[1])) {
      optionsObj = args[1];
    }
  } else if (args[0] instanceof URL) {
    rawUrl = args[0].toString();
    if (isRecord(args[1])) {
      optionsObj = args[1];
    }
  } else if (isRecord(args[0])) {
    optionsObj = args[0];
  }

  if (optionsObj !== undefined && typeof optionsObj['socketPath'] === 'string') {
    return undefined;
  }

  let parsedUrl: URL | undefined;
  if (rawUrl !== undefined) {
    if (hasControlChar(rawUrl)) {
      return undefined;
    }
    try {
      parsedUrl = new URL(rawUrl);
    } catch (urlError: unknown) {
      if (urlError instanceof TypeError) {
        return undefined;
      }
      throw urlError;
    }
  }

  const effectiveProtocol =
    (optionsObj !== undefined && typeof optionsObj['protocol'] === 'string'
      ? optionsObj['protocol'].toLowerCase()
      : undefined) ??
    parsedUrl?.protocol.toLowerCase() ??
    defaultProtocol;
  if (effectiveProtocol !== 'http:' && effectiveProtocol !== 'https:') {
    return undefined;
  }

  const rawHostname =
    (optionsObj !== undefined && typeof optionsObj['hostname'] === 'string'
      ? optionsObj['hostname']
      : undefined) ??
    (optionsObj !== undefined && typeof optionsObj['host'] === 'string'
      ? optionsObj['host']
      : undefined) ??
    parsedUrl?.hostname;

  if (rawHostname === undefined) {
    return undefined;
  }
  const portValue = optionsObj?.['port'] ?? (parsedUrl?.port !== '' ? parsedUrl?.port : undefined);
  const host = formatHostForTelemetry(rawHostname, portValue);
  if (isCageLoopbackHost(rawHostname) && !isFakeAiHost(host)) {
    return undefined;
  }

  const rawPath =
    (optionsObj !== undefined && typeof optionsObj['path'] === 'string'
      ? optionsObj['path']
      : undefined) ??
    parsedUrl?.pathname ??
    '/';
  const pathOnly = stripQueryAndFragment(rawPath);

  const methodValue =
    optionsObj !== undefined && typeof optionsObj['method'] === 'string'
      ? stripControlChars(optionsObj['method'])
      : 'GET';

  const rawSignal = optionsObj?.['signal'];
  const signal = isAbortSignalLike(rawSignal) ? rawSignal : undefined;

  const rawTimeout = optionsObj?.['timeout'];
  const timeoutMs =
    typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : undefined;

  return {
    method: methodValue.toUpperCase() || 'GET',
    host,
    path: pathOnly,
    ...(signal !== undefined ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function createSyntheticIncomingMessage(status: 429 | 503): IncomingMessage {
  const payload =
    status === 503
      ? '{"error":"CrashBuddy injected synthetic upstream 503 Service Unavailable"}'
      : '{"error":"CrashBuddy injected synthetic upstream 429 Too Many Requests"}';
  const statusMessage = status === 503 ? 'Service Unavailable' : 'Too Many Requests';
  const chaosTag = `status-${status}`;

  const incoming = new Readable({
    read() {
      this.push(Buffer.from(payload, 'utf8'));
      this.push(null);
    },
  });

  Object.assign(incoming, {
    httpVersion: '1.1',
    httpVersionMajor: 1,
    httpVersionMinor: 1,
    statusCode: status,
    statusMessage,
    headers: {
      'content-type': 'application/json',
      'x-crashbuddy-chaos': chaosTag,
    },
    rawHeaders: ['content-type', 'application/json', 'x-crashbuddy-chaos', chaosTag],
    complete: true,
    trailers: {},
    rawTrailers: [],
  });

  return incoming as unknown as IncomingMessage;
}

function attachClientRequestHeaderMethods(
  req: Writable,
  headerStore: Map<string, string | number | readonly string[]>,
): void {
  Object.assign(req, {
    aborted: false,
    reusedSocket: false,
    setHeader(name: string, value: string | number | readonly string[]): Writable {
      headerStore.set(name.toLowerCase(), value);
      return req;
    },
    getHeader(name: string): string | number | readonly string[] | undefined {
      return headerStore.get(name.toLowerCase());
    },
    getHeaders(): Record<string, string | number | readonly string[]> {
      return Object.fromEntries(headerStore.entries());
    },
    getHeaderNames(): string[] {
      return Array.from(headerStore.keys());
    },
    hasHeader(name: string): boolean {
      return headerStore.has(name.toLowerCase());
    },
    removeHeader(name: string): void {
      headerStore.delete(name.toLowerCase());
    },
    setNoDelay(): Writable {
      return req;
    },
    setSocketKeepAlive(): Writable {
      return req;
    },
    flushHeaders(): void {
      const pseudoSocket = new EventEmitter();
      req.emit('socket', pseudoSocket);
    },
  });
}

function createSyntheticClientRequest(options: {
  readonly status: 429 | 503;
  readonly signal?: AbortSignal;
  readonly callback?: ((res: IncomingMessage) => void) | undefined;
  readonly onSettled: (aborted: boolean, status: number | null) => void;
}): ClientRequest {
  const headerStore = new Map<string, string | number | readonly string[]>();
  let abortedFlag = false;
  let responded = false;

  const cleanupSignal = (): void => {
    options.signal?.removeEventListener('abort', onSignalAbort);
  };

  const deliverResponse = (): void => {
    if (responded || abortedFlag) {
      return;
    }
    if (options.signal?.aborted === true) {
      abortNow(createAbortError(options.signal));
      return;
    }
    responded = true;
    cleanupSignal();

    const incoming = createSyntheticIncomingMessage(options.status);
    options.onSettled(false, options.status);
    req.emit('response', incoming);
  };

  const req = new Writable({
    autoDestroy: false,
    write(_chunk, _encoding, cb) {
      cb();
    },
    final(cb) {
      cb();
      queueMicrotask(deliverResponse);
    },
  });

  const abortNow = (err: Error): void => {
    if (abortedFlag || responded) {
      return;
    }
    abortedFlag = true;
    cleanupSignal();
    Object.assign(req, { aborted: true });
    options.onSettled(true, null);
    req.destroy(err);
  };

  const onSignalAbort = (): void => {
    abortNow(createAbortError(options.signal));
  };

  attachClientRequestHeaderMethods(req, headerStore);
  Object.assign(req, {
    setTimeout(_msecs: number, _cb?: () => void): Writable {
      return req;
    },
    abort(): void {
      abortNow(createAbortError(options.signal));
    },
  });

  if (options.callback !== undefined) {
    req.once('response', options.callback);
  }
  req.once('close', () => {
    cleanupSignal();
    if (!responded && !abortedFlag) {
      abortedFlag = true;
      options.onSettled(true, null);
    }
  });
  options.signal?.addEventListener('abort', onSignalAbort, { once: true });

  return req as unknown as ClientRequest;
}

/**
 * Clones `http.request` arguments for deferred execution, stripping the trailing response
 * callback (owned by `proxyReq`) and any `timeout` option (re-applied with remaining budget).
 */
function buildUnderlyingRequestArgs(
  rawArgs: readonly unknown[],
  hasCallback: boolean,
): unknown[] {
  const args = hasCallback ? rawArgs.slice(0, -1) : [...rawArgs];
  const optIndex =
    typeof args[0] === 'string' || args[0] instanceof URL
      ? isRecord(args[1]) && !(args[1] instanceof URL)
        ? 1
        : -1
      : isRecord(args[0])
        ? 0
        : -1;
  if (optIndex >= 0) {
    const originalOpt = args[optIndex];
    if (isRecord(originalOpt) && 'timeout' in originalOpt) {
      const clonedOpt: Record<string, unknown> = { ...originalOpt };
      delete clonedOpt['timeout'];
      args[optIndex] = clonedOpt;
    }
  }
  return args;
}

/**
 * Defers opening the underlying `http.request`/`https.request` socket until the chaos delay
 * completes (matching `fetch` semantics so offline hosts also experience latency), while honoring
 * `AbortSignal`, `req.setTimeout()`, `req.abort()`, and `req.destroy()` with zero timer leaks.
 */
function createDelayedClientRequest(options: {
  readonly delayMs: number;
  readonly rawFn: typeof import('node:http').request;
  readonly rawArgs: readonly unknown[];
  readonly signal?: AbortSignal;
  readonly initialTimeoutMs?: number;
  readonly callback?: ((res: IncomingMessage) => void) | undefined;
  readonly onSettled: (aborted: boolean, status: number | null) => void;
}): ClientRequest {
  const headerStore = new Map<string, string | number | readonly string[]>();
  const bufferedChunks: { readonly chunk: Buffer; readonly encoding?: BufferEncoding }[] = [];
  const delayController = new AbortController();

  let realReq: ClientRequest | undefined;
  let ended = false;
  let cancelled = false;
  let timeoutTimer: NodeJS.Timeout | undefined;
  let configuredTimeoutMs = options.initialTimeoutMs;
  let timeoutDeadlineAt: number | undefined;
  let timeoutFiredDuringDelay = false;

  const clearRequestTimeout = (): void => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
  };

  const cleanupListeners = (): void => {
    clearRequestTimeout();
    options.signal?.removeEventListener('abort', onCallerAbort);
  };

  const cancelDelay = (reason?: unknown): void => {
    if (cancelled) {
      return;
    }
    cancelled = true;
    cleanupListeners();
    if (!delayController.signal.aborted) {
      delayController.abort(reason ?? createAbortError(options.signal));
    }
    if (realReq !== undefined && !realReq.destroyed) {
      realReq.destroy(reason instanceof Error ? reason : undefined);
    }
  };

  const startUnderlyingRequest = (): void => {
    if (cancelled || proxyReq.destroyed) {
      return;
    }

    clearRequestTimeout();

    let remainingTimeoutMs: number | undefined;
    if (
      configuredTimeoutMs !== undefined &&
      timeoutDeadlineAt !== undefined &&
      !timeoutFiredDuringDelay
    ) {
      const remaining = Math.ceil(timeoutDeadlineAt - performance.now());
      if (remaining <= 0) {
        timeoutFiredDuringDelay = true;
        proxyReq.emit('timeout');
        if (cancelled || proxyReq.destroyed) {
          return;
        }
      } else {
        remainingTimeoutMs = remaining;
      }
    }

    const argsWithoutCb = buildUnderlyingRequestArgs(
      options.rawArgs,
      options.callback !== undefined,
    );
    const underlying = Reflect.apply(options.rawFn, undefined, argsWithoutCb) as ClientRequest;
    realReq = underlying;

    for (const [name, value] of headerStore.entries()) {
      underlying.setHeader(name, value);
    }

    // Forward every timeout emitted by the underlying request so req.setTimeout() works
    // whether armed before or after realReq exists.
    underlying.on('timeout', () => {
      if (!cancelled && !proxyReq.destroyed) {
        proxyReq.emit('timeout');
      }
    });

    if (remainingTimeoutMs !== undefined) {
      underlying.setTimeout(remainingTimeoutMs);
    }

    underlying.once('response', (res: IncomingMessage) => {
      cleanupListeners();
      options.onSettled(false, res.statusCode ?? null);
      proxyReq.emit('response', res);
    });
    underlying.once('error', (err: Error) => {
      cleanupListeners();
      options.onSettled(isAbortError(err, options.signal), null);
      if (!proxyReq.destroyed) {
        proxyReq.destroy(err);
      }
    });
    underlying.once('close', () => {
      cleanupListeners();
      if (underlying.destroyed) {
        options.onSettled(true, null);
      }
    });

    for (const item of bufferedChunks) {
      underlying.write(item.chunk);
    }
    bufferedChunks.length = 0;
    if (ended) {
      underlying.end();
    }
  };

  const proxyReq = new Writable({
    autoDestroy: false,
    write(chunk, encoding, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding);
      if (realReq !== undefined) {
        realReq.write(buf, cb);
      } else {
        bufferedChunks.push({ chunk: buf });
        cb();
      }
    },
    final(cb) {
      ended = true;
      cb();
      if (realReq !== undefined) {
        realReq.end();
        return;
      }
      if (cancelled || proxyReq.destroyed) {
        return;
      }
      void sleepWithAbort(options.delayMs, delayController.signal)
        .then(() => {
          startUnderlyingRequest();
        })
        .catch((abortErr: unknown) => {
          cleanupListeners();
          options.onSettled(true, null);
          if (!proxyReq.destroyed) {
            proxyReq.destroy(abortErr instanceof Error ? abortErr : new Error(String(abortErr)));
          }
        });
    },
  });

  const armTimeoutTimer = (msecs: number): void => {
    clearRequestTimeout();
    timeoutFiredDuringDelay = false;
    if (!Number.isFinite(msecs) || msecs <= 0) {
      configuredTimeoutMs = undefined;
      timeoutDeadlineAt = undefined;
      return;
    }
    configuredTimeoutMs = msecs;
    timeoutDeadlineAt = performance.now() + msecs;
    timeoutTimer = setTimeout(() => {
      timeoutTimer = undefined;
      if (!cancelled && realReq === undefined && !proxyReq.destroyed) {
        timeoutFiredDuringDelay = true;
        proxyReq.emit('timeout');
      }
    }, msecs);
    timeoutTimer.unref();
  };

  const onCallerAbort = (): void => {
    const abortErr = createAbortError(options.signal);
    Object.assign(proxyReq, { aborted: true });
    cancelDelay(abortErr);
    options.onSettled(true, null);
    if (!proxyReq.destroyed) {
      proxyReq.destroy(abortErr);
    }
  };

  attachClientRequestHeaderMethods(proxyReq, headerStore);
  Object.assign(proxyReq, {
    setTimeout(msecs: number, cb?: () => void): Writable {
      if (cb !== undefined) {
        proxyReq.once('timeout', cb);
      }
      if (realReq !== undefined) {
        realReq.setTimeout(msecs);
      } else {
        armTimeoutTimer(msecs);
      }
      return proxyReq;
    },
    abort(): void {
      const abortErr = createAbortError(options.signal);
      Object.assign(proxyReq, { aborted: true });
      cancelDelay(abortErr);
      options.onSettled(true, null);
      if (!proxyReq.destroyed) {
        proxyReq.destroy(abortErr);
      }
    },
  });

  if (options.callback !== undefined) {
    proxyReq.once('response', options.callback);
  }
  if (options.initialTimeoutMs !== undefined) {
    armTimeoutTimer(options.initialTimeoutMs);
  }

  proxyReq.once('close', () => {
    cancelDelay();
    options.onSettled(true, null);
  });

  if (options.signal?.aborted === true) {
    queueMicrotask(onCallerAbort);
  } else {
    options.signal?.addEventListener('abort', onCallerAbort, { once: true });
  }

  return proxyReq as unknown as ClientRequest;
}

/**
 * Patches `node:http` and `node:https` `request`/`get` methods so SDKs using core HTTP modules
 * are tracked for N+1 outbound calls and chaos simulation without intercepting loopback calls.
 */
export function patchNodeHttpModules(options: {
  readonly httpMod: NodeHttpLikeModule;
  readonly httpsMod: NodeHttpLikeModule;
  readonly rawHttpRequest: typeof import('node:http').request;
  readonly rawHttpsRequest: typeof import('node:https').request;
  readonly readControlState: () => CageControlState;
  readonly emitTelemetry: TelemetryEmitter;
}): void {
  const invokeWrapped = (
    protocol: 'http:' | 'https:',
    rawFn: typeof import('node:http').request,
    rawArgs: readonly unknown[],
    autoEnd: boolean,
  ): ClientRequest => {
    const target = normalizeNodeRequestOptions(protocol, rawArgs);
    if (target === undefined) {
      const req = Reflect.apply(rawFn, undefined, [...rawArgs]) as ClientRequest;
      if (autoEnd) {
        req.end();
      }
      return req;
    }

    const control = options.readControlState();
    const chaosMode = control.mode;
    const startedAt = performance.now();
    const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));

    let emitted = false;
    const emitOnce = (aborted: boolean, status: number | null): void => {
      if (emitted) {
        return;
      }
      emitted = true;
      options.emitTelemetry({
        type: 'outbound',
        ts: Date.now(),
        method: target.method,
        host: target.host,
        path: target.path,
        chaosMode,
        aborted,
        durationMs: elapsed(),
        status,
      });
    };

    const lastArg = rawArgs[rawArgs.length - 1];
    const maybeCb = isResponseCallback(lastArg) ? lastArg : undefined;

    if (chaosMode === 'status-503' || chaosMode === 'status-429') {
      const syntheticReq = createSyntheticClientRequest({
        status: chaosMode === 'status-503' ? 503 : 429,
        ...(target.signal !== undefined ? { signal: target.signal } : {}),
        callback: maybeCb,
        onSettled: emitOnce,
      });
      if (autoEnd) {
        syntheticReq.end();
      }
      return syntheticReq;
    }

    if (chaosMode === 'delay') {
      const delayedReq = createDelayedClientRequest({
        delayMs: control.delayMs ?? DEFAULT_CHAOS_DELAY_MS,
        rawFn,
        rawArgs,
        ...(target.signal !== undefined ? { signal: target.signal } : {}),
        ...(target.timeoutMs !== undefined ? { initialTimeoutMs: target.timeoutMs } : {}),
        callback: maybeCb,
        onSettled: emitOnce,
      });
      if (autoEnd) {
        delayedReq.end();
      }
      return delayedReq;
    }

    const req = Reflect.apply(rawFn, undefined, [...rawArgs]) as ClientRequest;

    req.once('response', (res: IncomingMessage) => {
      emitOnce(false, res.statusCode ?? null);
    });
    req.once('error', (err: Error) => {
      emitOnce(isAbortError(err, target.signal), null);
    });
    req.once('close', () => {
      if (!emitted && req.destroyed) {
        emitOnce(true, null);
      }
    });

    if (autoEnd) {
      req.end();
    }
    return req;
  };

  options.httpMod.request = ((...args: unknown[]) =>
    invokeWrapped('http:', options.rawHttpRequest, args, false)) as typeof options.httpMod.request;
  options.httpMod.get = ((...args: unknown[]) =>
    invokeWrapped('http:', options.rawHttpRequest, args, true)) as typeof options.httpMod.get;
  options.httpsMod.request = ((...args: unknown[]) =>
    invokeWrapped('https:', options.rawHttpsRequest, args, false)) as typeof options.httpsMod.request;
  options.httpsMod.get = ((...args: unknown[]) =>
    invokeWrapped('https:', options.rawHttpsRequest, args, true)) as typeof options.httpsMod.get;
}
