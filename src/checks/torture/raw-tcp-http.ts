import { Socket, connect as netConnect, isIP } from 'node:net';
import { TLSSocket, connect as tlsConnect } from 'node:tls';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { HttpProbeResponse } from '../http-probe.js';

export type RawSocket = Socket | TLSSocket;

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii');
const LINE_DELIMITER = Buffer.from('\r\n', 'ascii');
const DEFAULT_SOCKET_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
const MAX_HEADER_BYTES = 32 * 1024;

export interface RawSocketOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RawHttpReadOptions extends RawSocketOptions {
  readonly maxBodyBytes?: number;
}

export interface ChunkedDecodeResult {
  readonly body: Buffer;
  readonly truncated: boolean;
  readonly complete: boolean;
  readonly malformed: boolean;
}

const ignoreLateSocketError = (_err: Error): void => {
  // Intentional no-op sink attached so post-teardown RST/EPIPE emissions never crash Node.
};

function ensureSocketErrorGuard(socket: RawSocket): void {
  if (!socket.listeners('error').includes(ignoreLateSocketError)) {
    socket.on('error', ignoreLateSocketError);
  }
}

function normalizeConnectHost(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

/**
 * Formats a valid RFC 9110 `Host` header value, guaranteeing IPv6 literals are bracketed
 * (e.g. `[::1]:3000` or `[::1]`).
 */
export function formatHttpHostHeader(targetUrl: URL): string {
  const bareHost = normalizeConnectHost(targetUrl.hostname);
  const formattedHost = bareHost.includes(':') ? `[${bareHost}]` : bareHost;
  return targetUrl.port !== '' ? `${formattedHost}:${targetUrl.port}` : formattedHost;
}

function getTargetPort(url: URL): number {
  if (url.port !== '') {
    return Number(url.port);
  }
  return url.protocol === 'https:' ? 443 : 80;
}

function normalizeTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_SOCKET_TIMEOUT_MS;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `timeoutMs must be a positive finite number, received ${String(timeoutMs)}.`,
    );
  }
  return Math.max(1, Math.trunc(timeoutMs));
}

function createAbortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'Raw TCP operation aborted.',
  );
}

/**
 * Structurally decodes an HTTP/1.1 `Transfer-Encoding: chunked` body (RFC 9112 §7.1)
 * up to `maxBodyBytes`, accurately handling chunk extensions, trailer headers, and
 * chunk payloads that happen to contain `\r\n0\r\n\r\n`.
 */
export function decodeChunkedBody(raw: Buffer, maxBodyBytes: number): ChunkedDecodeResult {
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError(
      `maxBodyBytes must be a non-negative safe integer, received ${String(maxBodyBytes)}.`,
    );
  }

  const parts: Buffer[] = [];
  let total = 0;
  let offset = 0;
  let truncated = false;
  let complete = false;
  let malformed = false;

  while (offset < raw.length) {
    const lineEnd = raw.indexOf(LINE_DELIMITER, offset);
    if (lineEnd < 0) {
      break;
    }

    const sizeLine = raw.subarray(offset, lineEnd).toString('ascii');
    const semiIdx = sizeLine.indexOf(';');
    const sizeHex = (semiIdx >= 0 ? sizeLine.slice(0, semiIdx) : sizeLine).trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      malformed = true;
      break;
    }

    const chunkSize = Number.parseInt(sizeHex, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      malformed = true;
      break;
    }

    offset = lineEnd + 2;

    if (chunkSize === 0) {
      // Consume optional trailer header lines until the terminating empty line (`\r\n`).
      let trailerOffset = offset;
      while (trailerOffset < raw.length) {
        const trailerLineEnd = raw.indexOf(LINE_DELIMITER, trailerOffset);
        if (trailerLineEnd < 0) {
          // Wait for the remaining bytes of the trailer section / final CRLF.
          break;
        }
        if (trailerLineEnd === trailerOffset) {
          complete = true;
          break;
        }
        trailerOffset = trailerLineEnd + 2;
      }
      break;
    }

    const remainingCap = maxBodyBytes - total;
    const availableInBuffer = raw.length - offset;

    if (chunkSize > remainingCap) {
      if (availableInBuffer >= remainingCap) {
        if (remainingCap > 0) {
          parts.push(raw.subarray(offset, offset + remainingCap));
        }
        truncated = true;
      } else if (availableInBuffer > 0) {
        // Incomplete chunk that has not yet reached maxBodyBytes; retain for EOF fallback.
        parts.push(raw.subarray(offset, offset + availableInBuffer));
      }
      break;
    }

    if (availableInBuffer < chunkSize + 2) {
      const partialBytes = Math.min(chunkSize, availableInBuffer);
      if (partialBytes > 0) {
        parts.push(raw.subarray(offset, offset + partialBytes));
      }
      break;
    }

    // RFC 9112 §7.1 requires every chunk-data block to end with CRLF.
    if (raw[offset + chunkSize] !== 0x0d || raw[offset + chunkSize + 1] !== 0x0a) {
      malformed = true;
      break;
    }

    parts.push(raw.subarray(offset, offset + chunkSize));
    total += chunkSize;
    offset += chunkSize + 2;
  }

  return { body: Buffer.concat(parts), truncated, complete, malformed };
}

/**
 * Builds a raw HTTP/1.1 POST request Buffer with exact UTF-8 byte `Content-Length`,
 * IPv6-safe `Host` header, and deduplicated headers.
 */
export function buildHttp1PostRequestBuffer(
  targetUrl: URL,
  body: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8');
  const requestTarget = `${targetUrl.pathname || '/'}${targetUrl.search}`;

  const headerMap = new Map<string, { readonly name: string; readonly value: string }>([
    ['host', { name: 'Host', value: formatHttpHostHeader(targetUrl) }],
    ['connection', { name: 'Connection', value: 'close' }],
    ['content-type', { name: 'Content-Type', value: 'application/json' }],
    ['content-length', { name: 'Content-Length', value: String(bodyBuf.length) }],
  ]);

  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      const trimmedKey = key.trim();
      if (trimmedKey === '' || /[\r\n:]/.test(trimmedKey) || /[\r\n]/.test(value)) {
        throw new Error('Header names and values cannot be empty or contain CR/LF/colon delimiters.');
      }
      const lower = trimmedKey.toLowerCase();
      if (lower === 'host' || lower === 'content-length') {
        throw new Error(`Cannot override managed HTTP header "${trimmedKey}" in raw request.`);
      }
      headerMap.set(lower, { name: trimmedKey, value });
    }
  }

  const headerLines = [
    `POST ${requestTarget} HTTP/1.1`,
    ...Array.from(headerMap.values(), (entry) => `${entry.name}: ${entry.value}`),
  ];

  const headerBuf = Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'latin1');
  return Buffer.concat([headerBuf, bodyBuf]);
}

/** Opens a TCP (or TLS for https:) socket with `TCP_NODELAY` enabled and bounded timeout/abort cleanup. */
export function connectRawSocket(targetUrl: URL, options: RawSocketOptions = {}): Promise<RawSocket> {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const host = normalizeConnectHost(targetUrl.hostname);
  const port = getTargetPort(targetUrl);

  if (options.signal?.aborted === true) {
    return Promise.reject(createAbortError(options.signal));
  }

  return new Promise<RawSocket>((resolveConnect, rejectConnect) => {
    let settled = false;
    const isTls = targetUrl.protocol === 'https:';
    const connectEvent = isTls ? 'secureConnect' : 'connect';

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
      socket.removeListener(connectEvent, onConnected);
    };

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (!socket.destroyed) {
        socket.destroy();
      }
      rejectConnect(err);
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onAbort = (): void => {
      fail(createAbortError(options.signal));
    };

    const onConnected = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      socket.setNoDelay(true);
      resolveConnect(socket);
    };

    // RFC 6066 prohibits IP literals in TLS SNI servername (and Node emits DEP0123).
    const socket: RawSocket = isTls
      ? tlsConnect({ host, port, ...(isIP(host) === 0 ? { servername: host } : {}) })
      : netConnect({ host, port });

    // Attach permanent error sink immediately so timeout/abort teardown can never throw unhandled 'error'.
    ensureSocketErrorGuard(socket);
    socket.once(connectEvent, onConnected);
    socket.once('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Raw TCP connection to ${formatHttpHostHeader(targetUrl)} timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();
  });
}

/**
 * Writes a Buffer to a connected socket and waits for callback completion and backpressure drain,
 * enforcing bounded timeout and AbortSignal cancellation.
 */
export function writeBufferAndDrain(
  socket: RawSocket,
  chunk: Buffer,
  options: RawSocketOptions = {},
): Promise<void> {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);

  if (options.signal?.aborted === true) {
    return Promise.reject(createAbortError(options.signal));
  }
  if (chunk.length === 0) {
    return Promise.resolve();
  }
  if (socket.destroyed || !socket.writable) {
    return Promise.reject(new Error('Socket closed before write completed.'));
  }

  ensureSocketErrorGuard(socket);

  return new Promise<void>((resolveWrite, rejectWrite) => {
    let settled = false;
    let drained = true;
    let callbackDone = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.removeListener('drain', onDrain);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
    };

    const maybeResolve = (): void => {
      if (!settled && drained && callbackDone) {
        settled = true;
        cleanup();
        resolveWrite();
      }
    };

    const fail = (err: Error, destroySocket: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (destroySocket && !socket.destroyed) {
        socket.destroy();
      }
      rejectWrite(err);
    };

    const onDrain = (): void => {
      drained = true;
      maybeResolve();
    };
    const onError = (err: Error): void => {
      fail(err, false);
    };
    const onClose = (): void => {
      fail(new Error('Socket closed during buffered write.'), false);
    };
    const onAbort = (): void => {
      fail(createAbortError(options.signal), true);
    };

    socket.on('error', onError);
    socket.on('close', onClose);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Raw TCP write timed out after ${timeoutMs}ms.`), true);
    }, timeoutMs);
    timer.unref();

    try {
      drained = socket.write(chunk, (writeErr?: Error | null) => {
        if (writeErr !== undefined && writeErr !== null) {
          fail(writeErr, false);
          return;
        }
        callbackDone = true;
        maybeResolve();
      });
    } catch (syncWriteErr: unknown) {
      fail(
        syncWriteErr instanceof Error ? syncWriteErr : new Error(String(syncWriteErr)),
        false,
      );
      return;
    }

    if (!drained && !settled) {
      socket.once('drain', onDrain);
    }
  });
}

/**
 * Abruptly terminates a TCP socket with RST when supported on plain connected `net.Socket`
 * instances, falling back cleanly to `destroy()` for `TLSSocket` or unconnected sockets
 * without risking unhandled `'error'` events or `ERR_INVALID_HANDLE_TYPE`.
 */
export function destroySocketAbruptly(socket: RawSocket): void {
  if (socket.destroyed) {
    return;
  }
  ensureSocketErrorGuard(socket);

  if (
    !(socket instanceof TLSSocket) &&
    socket instanceof Socket &&
    !socket.connecting &&
    socket.readyState !== 'closed' &&
    typeof socket.resetAndDestroy === 'function'
  ) {
    socket.resetAndDestroy();
    return;
  }

  socket.destroy();
}

function parseHttpHeadersBlock(headerText: string): {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
} {
  const lines = headerText.split('\r\n');
  const statusLine = lines[0] ?? '';
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/.exec(statusLine);
  if (match === null || match[1] === undefined) {
    throw new Error(`Malformed HTTP status line: "${sanitizeForTerminal(statusLine.slice(0, 80))}"`);
  }

  const status = Number.parseInt(match[1], 10);
  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) {
      continue;
    }
    const name = line.slice(0, colonIdx).trim().toLowerCase();
    const value = line.slice(colonIdx + 1).trim();
    const prev = headers[name];
    headers[name] = prev !== undefined ? `${prev}, ${value}` : value;
  }

  return { status, headers };
}

function parseContentLengthHeader(rawHeader: string | undefined): number | undefined {
  if (rawHeader === undefined) {
    return undefined;
  }
  const tokens = rawHeader
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (tokens.length === 0) {
    return undefined;
  }

  let parsedLength: number | undefined;
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) {
      return undefined;
    }
    const value = Number.parseInt(token, 10);
    if (!Number.isSafeInteger(value) || value < 0) {
      return undefined;
    }
    if (parsedLength !== undefined && parsedLength !== value) {
      throw new Error(`Conflicting Content-Length header values received: "${sanitizeForTerminal(rawHeader)}"`);
    }
    parsedLength = value;
  }

  return parsedLength;
}

function isBodylessStatus(status: number): boolean {
  return status === 204 || status === 304 || (status >= 100 && status < 200);
}

interface ParsedHeaderState {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyOffset: number;
  readonly isChunked: boolean;
  readonly contentLength: number | undefined;
  readonly isBodyless: boolean;
}

function tryParseFinalHeaders(combined: Buffer): ParsedHeaderState | undefined {
  let cursor = 0;

  while (cursor < combined.length) {
    const delimIdx = combined.indexOf(HEADER_DELIMITER, cursor);
    if (delimIdx < 0) {
      return undefined;
    }

    const parsed = parseHttpHeadersBlock(combined.subarray(cursor, delimIdx).toString('latin1'));
    const nextOffset = delimIdx + HEADER_DELIMITER.length;

    // Skip interim 1xx informational responses (e.g. 100 Continue, 103 Early Hints),
    // except 101 Switching Protocols which terminates normal HTTP/1.1 framing.
    if (parsed.status >= 100 && parsed.status < 200 && parsed.status !== 101) {
      cursor = nextOffset;
      continue;
    }

    const transferEncoding = parsed.headers['transfer-encoding']?.toLowerCase() ?? '';
    const isChunked = transferEncoding.split(',').some((token) => token.trim() === 'chunked');
    // RFC 9112 §6.3: Transfer-Encoding overrides Content-Length when both are present.
    const contentLength = isChunked
      ? undefined
      : parseContentLengthHeader(parsed.headers['content-length']);

    return {
      status: parsed.status,
      headers: parsed.headers,
      bodyOffset: nextOffset,
      isChunked,
      contentLength,
      isBodyless: isBodylessStatus(parsed.status),
    };
  }

  return undefined;
}

/**
 * Reads an HTTP/1.1 response from an open socket up to `maxBodyBytes`, decoding chunked bodies
 * and enforcing strict timeout/abort cancellation with guaranteed socket destruction.
 */
export function readRawHttpResponse(
  socket: RawSocket,
  requestUrl: string,
  options: RawHttpReadOptions = {},
): Promise<HttpProbeResponse> {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError(
      `maxBodyBytes must be a non-negative safe integer, received ${String(maxBodyBytes)}.`,
    );
  }

  const maxRawBytes = maxBodyBytes + MAX_HEADER_BYTES;
  const startedAt = performance.now();

  if (options.signal?.aborted === true) {
    destroySocketAbruptly(socket);
    return Promise.reject(createAbortError(options.signal));
  }

  if (socket.destroyed) {
    return Promise.reject(new Error('Socket was already closed before reading HTTP response.'));
  }

  ensureSocketErrorGuard(socket);

  return new Promise<HttpProbeResponse>((resolveRead, rejectRead) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalRawBytes = 0;
    let parsedHeaderInfo: ParsedHeaderState | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.removeListener('data', onData);
      socket.removeListener('end', onEnd);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onError);
      if (!socket.destroyed) {
        socket.destroy();
      }
    };

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectRead(err);
    };

    const finishFromBuffers = (): void => {
      if (settled) {
        return;
      }
      settled = true;

      try {
        const combined = Buffer.concat(chunks);
        const headerInfo = parsedHeaderInfo ?? tryParseFinalHeaders(combined);
        if (headerInfo === undefined) {
          cleanup();
          rejectRead(new Error('HTTP connection closed before receiving complete headers.'));
          return;
        }

        const rawBody = combined.subarray(headerInfo.bodyOffset);
        let finalBody: Buffer;
        let truncated = false;

        if (headerInfo.isBodyless) {
          finalBody = Buffer.alloc(0);
          truncated = false;
        } else if (headerInfo.isChunked) {
          const decoded = decodeChunkedBody(rawBody, maxBodyBytes);
          finalBody = decoded.body;
          truncated = decoded.truncated || (!decoded.complete && totalRawBytes >= maxRawBytes);
        } else if (headerInfo.contentLength !== undefined) {
          const targetLen = Math.min(headerInfo.contentLength, maxBodyBytes);
          finalBody = rawBody.length > targetLen ? rawBody.subarray(0, targetLen) : rawBody;
          truncated = headerInfo.contentLength > maxBodyBytes || totalRawBytes >= maxRawBytes;
        } else if (rawBody.length > maxBodyBytes) {
          finalBody = rawBody.subarray(0, maxBodyBytes);
          truncated = true;
        } else {
          finalBody = rawBody;
          truncated = totalRawBytes >= maxRawBytes;
        }

        cleanup();
        resolveRead({
          url: requestUrl,
          status: headerInfo.status,
          headers: headerInfo.headers,
          bodyText: finalBody.toString('utf8'),
          bodyTruncated: truncated,
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        });
      } catch (parseErr: unknown) {
        cleanup();
        rejectRead(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
      }
    };

    const onAbort = (): void => {
      fail(createAbortError(options.signal));
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onEnd = (): void => {
      finishFromBuffers();
    };

    const onClose = (): void => {
      if (!settled) {
        finishFromBuffers();
      }
    };

    const onData = (chunk: Buffer): void => {
      if (settled) {
        return;
      }

      const remaining = maxRawBytes - totalRawBytes;
      if (remaining > 0) {
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        totalRawBytes += slice.length;
      }

      if (parsedHeaderInfo === undefined) {
        const combined = Buffer.concat(chunks);
        try {
          parsedHeaderInfo = tryParseFinalHeaders(combined);
        } catch (headerErr: unknown) {
          fail(headerErr instanceof Error ? headerErr : new Error(String(headerErr)));
          return;
        }

        if (parsedHeaderInfo === undefined) {
          if (totalRawBytes >= MAX_HEADER_BYTES) {
            fail(new Error('HTTP response headers exceeded maximum allowed size.'));
          }
          return;
        }
      }

      const bodyLen = totalRawBytes - parsedHeaderInfo.bodyOffset;

      if (parsedHeaderInfo.isBodyless) {
        finishFromBuffers();
        return;
      }

      if (parsedHeaderInfo.isChunked) {
        if (totalRawBytes >= maxRawBytes) {
          finishFromBuffers();
          return;
        }
        const combined = Buffer.concat(chunks);
        const decoded = decodeChunkedBody(combined.subarray(parsedHeaderInfo.bodyOffset), maxBodyBytes);
        if (decoded.complete || decoded.truncated || decoded.malformed) {
          finishFromBuffers();
        }
        return;
      }

      if (parsedHeaderInfo.contentLength !== undefined) {
        const neededBodyBytes = Math.min(parsedHeaderInfo.contentLength, maxBodyBytes);
        if (bodyLen >= neededBodyBytes || totalRawBytes >= maxRawBytes) {
          finishFromBuffers();
        }
        return;
      }

      if (bodyLen > maxBodyBytes || totalRawBytes >= maxRawBytes) {
        finishFromBuffers();
      }
    };

    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Raw HTTP response timed out after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref();
  });
}
