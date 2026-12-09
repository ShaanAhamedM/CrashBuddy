import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

/** The ways a dependency (database, cache) can misbehave. */
export type ProxyFault = 'down' | 'slow';

export const PROXY_FAULTS: readonly ProxyFault[] = ['down', 'slow'];

export function isProxyFault(name: string): name is ProxyFault {
  return PROXY_FAULTS.some((fault) => fault === name);
}

/** How long the `slow` fault holds back everything that passes through. */
export const PROXY_SLOW_DELAY_MS = 3_000;

const LOOPBACK = '127.0.0.1';
const RELISTEN_ATTEMPTS = 40;
const RELISTEN_WAIT_MS = 50;

export interface ProxyTarget {
  readonly host: string;
  readonly port: number;
}

export interface TcpProxyOptions {
  /** The real dependency the proxy passes bytes to. */
  readonly target: ProxyTarget;
  /** Overrides the `slow` delay. Meant for tests. */
  readonly slowDelayMs?: number;
}

export interface TcpProxyHandle {
  /** Local port the app should connect to. It stays the same when the proxy goes down and up. */
  readonly port: number;
  /** Switches the misbehaviour on, or off with `undefined`. Resolves once it has taken effect. */
  setFault(fault: ProxyFault | undefined): Promise<void>;
  /** Number of pieces of data carried in either direction since the proxy started. */
  carried(): number;
  stop(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function listenOn(server: Server, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onError);
    server.listen(port, LOOPBACK, () => {
      server.off('error', onError);
      resolve();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
  });
}

/**
 * A pass-through for a TCP dependency on this machine. The app connects to the proxy (127.0.0.1)
 * and every byte is carried to the real dependency and back, unchanged. The proxy can then be told
 * to go away or to hold everything back, which is what a real outage looks like to the app.
 * It never opens a connection to anywhere except the one target it was given.
 */
export async function startTcpProxy(options: TcpProxyOptions): Promise<TcpProxyHandle> {
  const slowDelayMs = options.slowDelayMs ?? PROXY_SLOW_DELAY_MS;
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();
  let fault: ProxyFault | undefined;
  let carried = 0;
  let stopped = false;

  function destroyAllSockets(): void {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers.clear();
    for (const socket of sockets) {
      socket.destroy();
    }
    sockets.clear();
  }

  /** Writes to `to`, holding the data back first while the proxy is slow. */
  function pass(to: Socket, chunk: Buffer): void {
    carried += 1;
    if (fault !== 'slow') {
      to.write(chunk);
      return;
    }
    const timer = setTimeout(() => {
      timers.delete(timer);
      if (!to.destroyed) {
        to.write(chunk);
      }
    }, slowDelayMs);
    timer.unref();
    timers.add(timer);
  }

  const server = createServer((client) => {
    if (fault === 'down' || stopped) {
      client.destroy();
      return;
    }
    const upstream = connect({ host: options.target.host, port: options.target.port });
    sockets.add(client);
    sockets.add(upstream);

    const closeBoth = (): void => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('data', (chunk: Buffer) => {
      pass(upstream, chunk);
    });
    upstream.on('data', (chunk: Buffer) => {
      pass(client, chunk);
    });
    // A refused or reset connection on either side ends both. The app sees a closed connection.
    client.on('error', closeBoth);
    upstream.on('error', closeBoth);
    client.on('close', closeBoth);
    upstream.on('close', closeBoth);
  });

  await listenOn(server, 0);
  const { port } = server.address() as AddressInfo;

  async function listenAgain(): Promise<void> {
    // The port was just released. On some systems it is not reusable for a moment.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await listenOn(server, port);
        return;
      } catch (error: unknown) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'EADDRINUSE' || attempt >= RELISTEN_ATTEMPTS) {
          throw error;
        }
        await sleep(RELISTEN_WAIT_MS);
      }
    }
  }

  return {
    port,
    carried: () => carried,
    setFault: async (next) => {
      fault = next;
      if (next === 'down') {
        destroyAllSockets();
        await closeServer(server);
        return;
      }
      if (!server.listening && !stopped) {
        await listenAgain();
      }
    },
    stop: async () => {
      stopped = true;
      destroyAllSockets();
      await closeServer(server);
    },
  };
}
