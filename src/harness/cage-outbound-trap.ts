import type { ClientRequest, IncomingMessage } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import { Readable, Writable } from 'node:stream';
import type { CageChaosMode, CageControlState, CageTelemetryRecord } from '../types/cage.js';

export type TelemetryEmitter = (record: CageTelemetryRecord) => void;

export interface NodeHttpLikeModule {
  request: typeof import('node:http').request;
  get: typeof import('node:http').get;
}

const DEFAULT_CHAOS_DELAY_MS = 4_500;
const LOOPBACK_IPV4_MAPPED_RE = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i;
const VALID_MODES = new Set<CageChaosMode>(['passthrough', 'delay', 'status-503', 'status-429']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Returns true strictly for loopback hosts so local Next.js requests are never intercepted. */
export function isCageLoopbackHost(rawHost: string): boolean {
  const trimmed = rawHost.trim().toLowerCase().replace(/\.+$/, '');
  if (trimmed === '') {
    return false;
  }

  let hostname = trimmed;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) {
      return false;
    }
    hostname = trimmed.slice(1, closeIdx);
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      hostname = trimmed.slice(0, firstColon);
    }
  }

  if (hostname === 'localhost') {
    return true;
  }
  if (isIPv4(hostname)) {
    return hostname.startsWith('127.');
  }
  if (isIPv6(hostname)) {
    try {
      const canonical = new URL(`http://[${hostname}]/`).hostname.toLowerCase();
      return canonical === '[::1]' || LOOPBACK_IPV4_MAPPED_RE.test(canonical);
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
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function isAbortError(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  return error instanceof Error && error.name === 'AbortError';
}

function createSyntheticChaosResponse(status: 429 | 503): Response {
  const body =
    status === 503
      ? JSON.stringify({ error: 'CrashTest injected synthetic upstream 503 Service Unavailable' })
      : JSON.stringify({ error: 'CrashTest injected synthetic upstream 429 Too Many Requests' });
  return new Response(body, {
    status,
    statusText: status === 503 ? 'Service Unavailable' : 'Too Many Requests',
    headers: {
      'content-type': 'application/json',
      'x-crashtest-chaos': `status-${status}`,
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
 * Builds an mtimeMs+ino-cached control file reader using unwrapped `statSync` and `readFileSync`
 * so chaos mode polling never triggers fs_write traps or extra overhead.
 */
export function createControlStateReader(
  controlPath: string | undefined,
  statSyncFn: typeof import('node:fs').statSync,
  readFileSyncFn: typeof import('node:fs').readFileSync,
): () => CageControlState {
  let cachedMtimeMs = -1;
  let cachedIno = -1;
  let cachedState: CageControlState = { mode: 'passthrough' };

  return (): CageControlState => {
    if (controlPath === undefined || controlPath === '') {
      return cachedState;
    }

    try {
      const stats = statSyncFn(controlPath);
      if (stats.mtimeMs === cachedMtimeMs && stats.ino === cachedIno) {
        return cachedState;
      }

      const raw = readFileSyncFn(controlPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (isRecord(parsed) && typeof parsed['mode'] === 'string') {
        const rawMode = parsed['mode'] as CageChaosMode;
        if (VALID_MODES.has(rawMode)) {
          const rawDelay = parsed['delayMs'];
          const nextState: CageControlState =
            typeof rawDelay === 'number' && Number.isFinite(rawDelay) && rawDelay >= 0
              ? { mode: rawMode, delayMs: rawDelay }
              : { mode: rawMode };
          cachedMtimeMs = stats.mtimeMs;
          cachedIno = stats.ino;
          cachedState = nextState;
          return cachedState;
        }
      }
      return { mode: 'passthrough' };
    } catch (readError: unknown) {
      // Missing or transiently replaced control file falls back safely to passthrough.
      if (readError instanceof Error) {
        return { mode: 'passthrough' };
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
    return init.method.toUpperCase();
  }
  if (typeof Request !== 'undefined' && input instanceof Request) {
    return input.method.toUpperCase();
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
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch (urlError: unknown) {
    // Relative or non-URL fetch targets are passed through untouched.
    if (urlError instanceof TypeError) {
      return undefined;
    }
    return undefined;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return undefined;
  }
  if (isCageLoopbackHost(parsed.hostname)) {
    return undefined;
  }

  return {
    host: parsed.host.toLowerCase(),
    path: parsed.pathname || '/',
  };
}

/** Patches `globalThis.fetch` with non-loopback telemetry & chaos mode injection. */
export function patchGlobalFetch(
  rawFetch: typeof globalThis.fetch,
  readControlState: () => CageControlState,
  emitTelemetry: TelemetryEmitter,
): void {
  globalThis.fetch = async function crashtestCageFetch(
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
    try {
      parsedUrl = new URL(rawUrl);
    } catch (urlError: unknown) {
      return urlError instanceof TypeError ? undefined : undefined;
    }
  }

  const rawHostname =
    (optionsObj !== undefined && typeof optionsObj['hostname'] === 'string'
      ? optionsObj['hostname']
      : undefined) ??
    (optionsObj !== undefined && typeof optionsObj['host'] === 'string'
      ? optionsObj['host']
      : undefined) ??
    parsedUrl?.hostname;

  if (rawHostname === undefined || isCageLoopbackHost(rawHostname)) {
    return undefined;
  }

  const portValue = optionsObj?.['port'] ?? (parsedUrl?.port !== '' ? parsedUrl?.port : undefined);
  const hostWithPort =
    portValue !== undefined && !rawHostname.includes(':')
      ? `${rawHostname}:${String(portValue)}`
      : rawHostname;

  const rawPath =
    (optionsObj !== undefined && typeof optionsObj['path'] === 'string'
      ? optionsObj['path']
      : undefined) ??
    parsedUrl?.pathname ??
    '/';
  const queryIdx = rawPath.indexOf('?');
  const pathOnly = (queryIdx >= 0 ? rawPath.slice(0, queryIdx) : rawPath) || '/';

  const methodValue =
    optionsObj !== undefined && typeof optionsObj['method'] === 'string'
      ? optionsObj['method']
      : 'GET';

  const rawSignal = optionsObj?.['signal'];
  const signal =
    rawSignal !== undefined &&
    rawSignal !== null &&
    typeof rawSignal === 'object' &&
    'aborted' in rawSignal
      ? (rawSignal as AbortSignal)
      : undefined;

  if (defaultProtocol !== 'http:' && defaultProtocol !== 'https:') {
    return undefined;
  }

  return {
    method: methodValue.toUpperCase(),
    host: hostWithPort.toLowerCase(),
    path: pathOnly,
    ...(signal !== undefined ? { signal } : {}),
  };
}

function createSyntheticClientRequest(options: {
  readonly status: 429 | 503;
  readonly signal?: AbortSignal;
  readonly callback?: ((res: IncomingMessage) => void) | undefined;
  readonly onSettled: (aborted: boolean, status: number | null) => void;
}): ClientRequest {
  const headers = new Map<string, string | number | readonly string[]>();
  let abortedFlag = false;
  let responded = false;

  const deliverResponse = (): void => {
    if (responded || abortedFlag) {
      return;
    }
    if (options.signal?.aborted === true) {
      abortedFlag = true;
      options.onSettled(true, null);
      req.destroy(createAbortError(options.signal));
      return;
    }
    responded = true;

    const payload =
      options.status === 503
        ? '{"error":"CrashTest injected synthetic upstream 503 Service Unavailable"}'
        : '{"error":"CrashTest injected synthetic upstream 429 Too Many Requests"}';
    const incoming = new Readable({
      read() {
        this.push(Buffer.from(payload, 'utf8'));
        this.push(null);
      },
    }) as Readable & {
      statusCode: number;
      statusMessage: string;
      headers: Record<string, string>;
      complete: boolean;
    };
    incoming.statusCode = options.status;
    incoming.statusMessage = options.status === 503 ? 'Service Unavailable' : 'Too Many Requests';
    incoming.headers = {
      'content-type': 'application/json',
      'x-crashtest-chaos': `status-${options.status}`,
    };
    incoming.complete = true;

    options.onSettled(false, options.status);
    options.callback?.(incoming as unknown as IncomingMessage);
    req.emit('response', incoming as unknown as IncomingMessage);
  };

  const req = new Writable({
    write(_chunk, _encoding, cb) {
      cb();
    },
    final(cb) {
      cb();
      queueMicrotask(deliverResponse);
    },
  }) as Writable & Record<string, unknown>;

  req['aborted'] = false;
  req['setHeader'] = (name: string, value: string | number | readonly string[]): unknown => {
    headers.set(name.toLowerCase(), value);
    return req;
  };
  req['getHeader'] = (name: string): string | number | readonly string[] | undefined =>
    headers.get(name.toLowerCase());
  req['removeHeader'] = (name: string): void => {
    headers.delete(name.toLowerCase());
  };
  req['setTimeout'] = (_msecs: number, _cb?: () => void): unknown => req;
  req['setNoDelay'] = (_noDelay?: boolean): unknown => req;
  req['setSocketKeepAlive'] = (_enable?: boolean, _initialDelay?: number): unknown => req;
  req['flushHeaders'] = (): void => {
    req.emit('socket', null);
  };
  req['abort'] = (): void => {
    if (!abortedFlag && !responded) {
      abortedFlag = true;
      req['aborted'] = true;
      options.onSettled(true, null);
      req.destroy(createAbortError(options.signal));
    }
  };

  const onSignalAbort = (): void => {
    if (!abortedFlag && !responded) {
      abortedFlag = true;
      req['aborted'] = true;
      options.onSettled(true, null);
      req.destroy(createAbortError(options.signal));
    }
  };
  options.signal?.addEventListener('abort', onSignalAbort, { once: true });

  return req as unknown as ClientRequest;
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

    if (chaosMode === 'status-503' || chaosMode === 'status-429') {
      const maybeCb =
        typeof rawArgs[rawArgs.length - 1] === 'function'
          ? (rawArgs[rawArgs.length - 1] as (res: IncomingMessage) => void)
          : undefined;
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

    const req = Reflect.apply(rawFn, undefined, [...rawArgs]) as ClientRequest;

    if (chaosMode === 'delay') {
      const origEnd = req.end.bind(req);
      let delayed = false;
      req.end = ((...endArgs: unknown[]): ClientRequest => {
        if (delayed) {
          return Reflect.apply(origEnd, req, endArgs) as ClientRequest;
        }
        delayed = true;
        void sleepWithAbort(control.delayMs ?? DEFAULT_CHAOS_DELAY_MS, target.signal)
          .then(() => {
            if (!req.destroyed) {
              Reflect.apply(origEnd, req, endArgs);
            }
          })
          .catch((abortErr: unknown) => {
            emitOnce(true, null);
            req.destroy(abortErr instanceof Error ? abortErr : new Error(String(abortErr)));
          });
        return req;
      }) as typeof req.end;
    }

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
