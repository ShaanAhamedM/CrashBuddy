import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The ways a fake outside service can misbehave. */
export type FakeApiFault =
  'error-500' | 'error-429' | 'reset' | 'garbage' | 'empty' | 'slow' | 'hang';

export const FAKE_API_FAULTS: readonly FakeApiFault[] = [
  'error-500',
  'error-429',
  'reset',
  'garbage',
  'empty',
  'slow',
  'hang',
];

export function isFakeApiFault(name: string): name is FakeApiFault {
  return FAKE_API_FAULTS.some((fault) => fault === name);
}

/** How long the `slow` fault waits before answering. */
export const SLOW_FAULT_DELAY_MS = 8_000;

const MAX_REMEMBERED_REQUESTS = 50;
const MAX_REMEMBERED_PATH_LENGTH = 120;
const GARBAGE_BODY = '<html><body>Service temporarily unavailable</body></html>';

export interface FakeApiRequest {
  readonly method: string;
  /** The path only. The query string is left out because it may carry keys or tokens. */
  readonly path: string;
}

export interface FakeApiOptions {
  /** JSON value answered while the service is healthy. Defaults to `{"ok": true}`. */
  readonly reply?: unknown;
  /** Overrides the `slow` delay. Meant for tests. */
  readonly slowDelayMs?: number;
}

export interface FakeApiHandle {
  /** Address to give the app, for example `http://127.0.0.1:41233`. */
  readonly url: string;
  /** Switches the misbehaviour on, or off with `undefined`. */
  setFault(fault: FakeApiFault | undefined): void;
  /** How many requests have arrived since the service started. */
  requestCount(): number;
  /** The most recent requests, oldest first. */
  recentRequests(): readonly FakeApiRequest[];
  stop(): Promise<void>;
}

function pathOf(request: IncomingMessage): string {
  const raw = request.url ?? '/';
  const end = raw.search(/[?#]/);
  const path = end === -1 ? raw : raw.slice(0, end);
  return path.slice(0, MAX_REMEMBERED_PATH_LENGTH);
}

function sendJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
  });
  response.end(body);
}

/**
 * Starts a small fake web service on a free port of this machine (127.0.0.1 only). It answers every
 * request the same way, so an app can be pointed at it instead of a real payment, email or other
 * outside service, and it can be told to fail in the ways real services fail.
 */
export async function startFakeApi(options: FakeApiOptions = {}): Promise<FakeApiHandle> {
  const healthyBody = JSON.stringify(options.reply ?? { ok: true });
  const slowDelayMs = options.slowDelayMs ?? SLOW_FAULT_DELAY_MS;
  const remembered: FakeApiRequest[] = [];
  let total = 0;
  let fault: FakeApiFault | undefined;
  const timers = new Set<NodeJS.Timeout>();

  const server: Server = createServer((request, response) => {
    total += 1;
    remembered.push({ method: request.method ?? 'GET', path: pathOf(request) });
    if (remembered.length > MAX_REMEMBERED_REQUESTS) {
      remembered.shift();
    }
    // Read and drop any request body so the app is never left waiting to send it.
    request.resume();

    switch (fault) {
      case 'error-500':
        sendJson(response, 500, JSON.stringify({ error: 'fake service failure' }));
        return;
      case 'error-429':
        response.setHeader('retry-after', '1');
        sendJson(response, 429, JSON.stringify({ error: 'fake service is rate limiting you' }));
        return;
      case 'reset':
        request.socket.resetAndDestroy();
        return;
      case 'garbage':
        sendJson(response, 200, GARBAGE_BODY);
        return;
      case 'empty':
        sendJson(response, 200, '');
        return;
      case 'hang':
        // Never answer. The connection is closed when the app gives up or the service stops.
        return;
      case 'slow': {
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (!response.destroyed) {
            sendJson(response, 200, healthyBody);
          }
        }, slowDelayMs);
        timer.unref();
        timers.add(timer);
        response.once('close', () => {
          clearTimeout(timer);
          timers.delete(timer);
        });
        return;
      }
      default:
        sendJson(response, 200, healthyBody);
    }
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${String(port)}`,
    setFault: (next) => {
      fault = next;
    },
    requestCount: () => total,
    recentRequests: () => [...remembered],
    stop: () =>
      new Promise<void>((resolveStop) => {
        for (const timer of timers) {
          clearTimeout(timer);
        }
        timers.clear();
        server.close(() => {
          resolveStop();
        });
        server.closeAllConnections();
      }),
  };
}
