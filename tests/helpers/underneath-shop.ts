import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';

/**
 * Small stand-in apps for the "things breaking underneath" checks. Each one has a home page that
 * needs nothing, and one page that depends on something underneath: `/pay` calls an outside web
 * service, `/data` talks to a database over TCP. The modes are the ways real apps handle (or fail
 * to handle) that dependency going wrong.
 */
export type ShopMode =
  /** Gives up after a short timeout and answers with a calm 503. */
  | 'good'
  /** The dependency failing kills the app. */
  | 'crashy'
  /** Catches errors but has no timeout, so a silent service keeps visitors waiting. */
  | 'no-timeout'
  /** Shows the visitor the raw error and its stack. */
  | 'leaky'
  /** After the first failure it answers 500 for good, even once the service is back. */
  | 'sticky';

export interface ShopOptions {
  readonly mode: ShopMode;
  /** Address of the outside web service, used by `/pay`. */
  readonly paymentsUrl?: string;
  /** Port of the database, used by `/data`. */
  readonly databasePort?: number;
}

export interface ShopHandle {
  readonly url: string;
  /** Stops the app and starts it again on the same port. */
  restart(): Promise<void>;
  /** From the next restart on, the home page answers 500, like an app that lost something. */
  breakHomePageOnRestart(): void;
  stop(): Promise<void>;
}

const CALL_TIMEOUT_MS = 300;

function askDatabase(port: number, timeoutMs: number | undefined): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    if (timeoutMs !== undefined) {
      socket.setTimeout(timeoutMs, () => {
        socket.destroy();
        reject(new Error('database timed out'));
      });
    }
    socket.once('error', reject);
    socket.once('close', () => {
      reject(new Error('database closed the connection'));
    });
    socket.once('data', (chunk: Buffer) => {
      socket.destroy();
      resolve(chunk.toString());
    });
    socket.once('connect', () => {
      socket.write('ping');
    });
  });
}

export async function startShop(options: ShopOptions): Promise<ShopHandle> {
  const { mode } = options;
  let broken = false;
  let homeBroken = false;
  let breakHomeOnRestart = false;
  let server: Server;
  let port = 0;

  const crash = (): void => {
    server.closeAllConnections();
    server.close();
  };

  const callDependency = async (path: string): Promise<string> => {
    const usesTimeout = mode === 'good' || mode === 'leaky';
    if (path === '/pay') {
      const answer = await fetch(`${options.paymentsUrl ?? ''}/charge`, {
        method: 'POST',
        ...(usesTimeout ? { signal: AbortSignal.timeout(CALL_TIMEOUT_MS) } : {}),
      });
      const data = (await answer.json()) as { ok?: boolean };
      if (!answer.ok) {
        throw new Error(`payments answered ${String(answer.status)}`);
      }
      return `paid ${String(data.ok)}`;
    }
    return askDatabase(options.databasePort ?? 0, usesTimeout ? CALL_TIMEOUT_MS : undefined);
  };

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = request.url ?? '/';
    if (path === '/') {
      response.writeHead(homeBroken ? 500 : 200).end('home');
      return;
    }
    if (path !== '/pay' && path !== '/data') {
      response.writeHead(404).end('not found');
      return;
    }
    if (broken) {
      response.writeHead(500).end('still broken');
      return;
    }
    try {
      const body = await callDependency(path);
      response.writeHead(200).end(body);
    } catch (error: unknown) {
      if (mode === 'crashy') {
        crash();
        return;
      }
      if (mode === 'leaky') {
        response.writeHead(500).end(error instanceof Error ? (error.stack ?? '') : '');
        return;
      }
      if (mode === 'sticky') {
        broken = true;
      }
      response.writeHead(503).end('temporarily unavailable');
    }
  };

  const listen = (): Promise<void> => {
    server = createServer((request, response) => {
      void handle(request, response);
    });
    return new Promise<void>((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  };
  const close = (): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });

  await listen();
  return {
    get url() {
      return `http://127.0.0.1:${String(port)}`;
    },
    restart: async () => {
      await close();
      broken = false;
      homeBroken = breakHomeOnRestart;
      await listen();
    },
    breakHomePageOnRestart: () => {
      breakHomeOnRestart = true;
    },
    stop: close,
  };
}
