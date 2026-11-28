import { Socket, connect as netConnect } from 'node:net';
import { TLSSocket, connect as tlsConnect } from 'node:tls';
import type { HttpProbeResponse } from '../http-probe.js';

export type RawSocket = Socket | TLSSocket;

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii');
const LINE_DELIMITER = Buffer.from('\r\n', 'ascii');

export interface RawSocketOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RawHttpReadOptions extends RawSocketOptions {
  readonly maxBodyBytes?: number;
}

function normalizeConnectHost(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function getTargetPort(url: URL): number {
  if (url.port !== '') {
    return Number(url.port);
  }
  return url.protocol === 'https:' ? 443 : 80;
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
 * Decodes an HTTP/1.1 `Transfer-Encoding: chunked` body up to `maxBodyBytes`.
 */
export function decodeChunkedBody(
  raw: Buffer,
  maxBodyBytes: number,
): { readonly body: Buffer; readonly truncated: boolean } {
  const parts: Buffer[] = [];
  let total = 0;
  let offset = 0;
  let truncated = false;

  while (offset < raw.length) {
    const lineEnd = raw.indexOf(LINE_DELIMITER, offset);
    if (lineEnd < 0) {
      break;
    }

    const sizeLine = raw.subarray(offset, lineEnd).toString('ascii');
    const semiIdx = sizeLine.indexOf(';');
    const sizeHex = (semiIdx >= 0 ? sizeLine.slice(0, semiIdx) : sizeLine).trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeHex)) {
      break;
    }

    const chunkSize = Number.parseInt(sizeHex, 16);
    offset = lineEnd + 2;
    if (chunkSize === 0) {
      break;
    }

    const available = Math.min(chunkSize, raw.length - offset);
    const remaining = maxBodyBytes - total;
    if (available > remaining) {
      if (remaining > 0) {
        parts.push(raw.subarray(offset, offset + remaining));
      }
      truncated = true;
      break;
    }

    parts.push(raw.subarray(offset, offset + available));
    total += available;
    offset += available;
    if (raw.subarray(offset, offset + 2).equals(LINE_DELIMITER)) {
      offset += 2;
    }
  }

  return { body: Buffer.concat(parts), truncated };
}

/** Builds a raw HTTP/1.1 POST request Buffer with exact UTF-8 byte `Content-Length` and `Connection: close`. */
export function buildHttp1PostRequestBuffer(
  targetUrl: URL,
  body: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8');
  const requestTarget = `${targetUrl.pathname || '/'}${targetUrl.search}`;
  const headerLines = [
    `POST ${requestTarget} HTTP/1.1`,
    `Host: ${targetUrl.host}`,
    'Connection: close',
    'Content-Type: application/json',
    `Content-Length: ${String(bodyBuf.length)}`,
  ];

  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
        throw new Error('Header names and values cannot contain CR/LF characters.');
      }
      headerLines.push(`${key}: ${value}`);
    }
  }

  const headerBuf = Buffer.from(`${headerLines.join('\r\n')}\r\n\r\n`, 'ascii');
  return Buffer.concat([headerBuf, bodyBuf]);
}

/** Opens a TCP (or TLS for https:) socket with `TCP_NODELAY` enabled and bounded timeout/abort cleanup. */
export function connectRawSocket(targetUrl: URL, options: RawSocketOptions = {}): Promise<RawSocket> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const host = normalizeConnectHost(targetUrl.hostname);
  const port = getTargetPort(targetUrl);

  if (options.signal?.aborted === true) {
    return Promise.reject(createAbortError(options.signal));
  }

  return new Promise<RawSocket>((resolveConnect, rejectConnect) => {
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      socket.removeListener('error', onError);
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
      // Guard against unhandled 'error' emissions on abrupt disconnects.
      socket.on('error', () => undefined);
      resolveConnect(socket);
    };

    const socket: RawSocket =
      targetUrl.protocol === 'https:'
        ? tlsConnect({ host, port, servername: host }, onConnected)
        : netConnect({ host, port }, onConnected);

    socket.once('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Raw TCP connection to ${targetUrl.host} timed out after ${timeoutMs}ms.`));
    }, Math.max(1, timeoutMs));
    timer.unref();
  });
}

/** Writes a Buffer to a connected socket and waits for callback completion and backpressure drain. */
export function writeBufferAndDrain(socket: RawSocket, chunk: Buffer): Promise<void> {
  if (chunk.length === 0) {
    return Promise.resolve();
  }
  if (socket.destroyed || !socket.writable) {
    return Promise.reject(new Error('Socket closed before write completed.'));
  }

  return new Promise<void>((resolveWrite, rejectWrite) => {
    let settled = false;
    let drained = true;
    let callbackDone = false;

    const cleanup = (): void => {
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

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectWrite(err);
    };

    const onDrain = (): void => {
      drained = true;
      maybeResolve();
    };
    const onError = (err: Error): void => {
      fail(err);
    };
    const onClose = (): void => {
      if (!settled) {
        fail(new Error('Socket closed during buffered write.'));
      }
    };

    socket.on('error', onError);
    socket.on('close', onClose);

    drained = socket.write(chunk, (writeErr?: Error | null) => {
      if (writeErr !== undefined && writeErr !== null) {
        fail(writeErr);
        return;
      }
      callbackDone = true;
      maybeResolve();
    });

    if (!drained) {
      socket.once('drain', onDrain);
    }
  });
}

/** Abruptly terminates a TCP socket with RST when supported, avoiding any unhandled 'error' events. */
export function destroySocketAbruptly(socket: RawSocket): void {
  if (socket.destroyed) {
    return;
  }
  if (socket instanceof Socket && typeof socket.resetAndDestroy === 'function') {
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
    throw new Error(`Malformed HTTP status line: "${statusLine.slice(0, 80)}"`);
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

/**
 * Reads an HTTP/1.1 response from an open socket up to `maxBodyBytes`, decoding chunked bodies
 * and enforcing strict timeout/abort cancellation with guaranteed socket destruction.
 */
export function readRawHttpResponse(
  socket: RawSocket,
  requestUrl: string,
  options: RawHttpReadOptions = {},
): Promise<HttpProbeResponse> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  const maxRawBytes = maxBodyBytes + 32 * 1024;
  const startedAt = performance.now();

  if (options.signal?.aborted === true) {
    destroySocketAbruptly(socket);
    return Promise.reject(createAbortError(options.signal));
  }

  return new Promise<HttpProbeResponse>((resolveRead, rejectRead) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let totalRawBytes = 0;
    let parsedHeaderInfo:
      | {
          readonly status: number;
          readonly headers: Readonly<Record<string, string>>;
          readonly bodyOffset: number;
        }
      | undefined;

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

    const finishFromBuffers = (): void => {
      if (settled) {
        return;
      }
      settled = true;

      try {
        const combined = Buffer.concat(chunks);
        const delimIdx = combined.indexOf(HEADER_DELIMITER);
        if (delimIdx < 0) {
          cleanup();
          rejectRead(new Error('HTTP connection closed before receiving complete headers.'));
          return;
        }

        const headerInfo =
          parsedHeaderInfo ??
          (() => {
            const parsed = parseHttpHeadersBlock(combined.subarray(0, delimIdx).toString('latin1'));
            return { ...parsed, bodyOffset: delimIdx + HEADER_DELIMITER.length };
          })();

        const rawBody = combined.subarray(headerInfo.bodyOffset);
        const transferEncoding = headerInfo.headers['transfer-encoding']?.toLowerCase() ?? '';
        let finalBody: Buffer;
        let truncated = totalRawBytes >= maxRawBytes;

        if (transferEncoding.includes('chunked')) {
          const decoded = decodeChunkedBody(rawBody, maxBodyBytes);
          finalBody = decoded.body;
          truncated = truncated || decoded.truncated;
        } else if (rawBody.length > maxBodyBytes) {
          finalBody = rawBody.subarray(0, maxBodyBytes);
          truncated = true;
        } else {
          finalBody = rawBody;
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

    const fail = (err: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectRead(err);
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

      const combined = Buffer.concat(chunks);
      if (parsedHeaderInfo === undefined) {
        const delimIdx = combined.indexOf(HEADER_DELIMITER);
        if (delimIdx >= 0) {
          try {
            const parsed = parseHttpHeadersBlock(combined.subarray(0, delimIdx).toString('latin1'));
            parsedHeaderInfo = { ...parsed, bodyOffset: delimIdx + HEADER_DELIMITER.length };
          } catch (headerErr: unknown) {
            fail(headerErr instanceof Error ? headerErr : new Error(String(headerErr)));
            return;
          }
        }
      }

      if (parsedHeaderInfo !== undefined) {
        const bodyLen = combined.length - parsedHeaderInfo.bodyOffset;
        const contentLenHeader = parsedHeaderInfo.headers['content-length'];
        const expectedLen =
          contentLenHeader !== undefined && /^\d+$/.test(contentLenHeader)
            ? Number.parseInt(contentLenHeader, 10)
            : undefined;
        const transferEncoding = parsedHeaderInfo.headers['transfer-encoding']?.toLowerCase() ?? '';
        const hasChunkTerminator =
          transferEncoding.includes('chunked') &&
          combined.indexOf(Buffer.from('\r\n0\r\n\r\n', 'ascii'), parsedHeaderInfo.bodyOffset) >=
            0;
        const chunkStartsAtZero =
          transferEncoding.includes('chunked') &&
          combined.subarray(parsedHeaderInfo.bodyOffset).toString('ascii').startsWith('0\r\n\r\n');

        if (
          totalRawBytes >= maxRawBytes ||
          (expectedLen !== undefined && bodyLen >= Math.min(expectedLen, maxBodyBytes)) ||
          hasChunkTerminator ||
          chunkStartsAtZero
        ) {
          finishFromBuffers();
        }
      }
    };

    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('close', onClose);
    socket.once('error', onError);
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error(`Raw HTTP response timed out after ${timeoutMs}ms.`));
    }, Math.max(1, timeoutMs));
    timer.unref();
  });
}
