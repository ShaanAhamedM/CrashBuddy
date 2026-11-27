import { createConnection, createServer } from 'node:net';

const CONNECT_PROBE_TIMEOUT_MS = 250;
const MAX_FREE_PORT_ATTEMPTS = 5;

/** Validates that a port number is an integer in the valid TCP range 1..65535. */
export function validatePort(port: number): void {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError(`Port must be an integer between 1 and 65535, received ${String(port)}.`);
  }
}

/**
 * Checks whether any local process is already accepting TCP connections on `host:port`.
 * On macOS/BSD, libuv's default SO_REUSEADDR allows binding `127.0.0.1:P` even when
 * another server is listening on `0.0.0.0:P` or `:::P`; probing with connect() catches
 * those wildcard listeners as well.
 */
async function isPortAcceptingConnections(port: number, host: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = createConnection({ host, port });

    const finish = (accepting: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(accepting);
    };

    const timer = setTimeout(() => {
      finish(false);
    }, CONNECT_PROBE_TIMEOUT_MS);
    timer.unref();

    socket.once('connect', () => {
      finish(true);
    });

    socket.once('error', () => {
      finish(false);
    });
  });
}

function createPortInUseError(port: number, host: string, cause?: unknown): Error {
  const err = new Error(
    `Port ${port} on ${host} is already in use by another process.`,
    cause !== undefined ? { cause } : undefined,
  );
  Object.assign(err, { code: 'EADDRINUSE' });
  return err;
}

async function bindAndReleasePort(port: number, host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    let settled = false;

    const fail = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      server.removeAllListeners();
      reject(error);
    };

    server.once('error', (error: Error) => {
      if (port !== 0 && 'code' in error && error.code === 'EADDRINUSE') {
        fail(createPortInUseError(port, host, error));
        return;
      }
      fail(error);
    });

    server.listen({ port, host, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address !== 'object') {
        server.close(() => {
          fail(new Error(`Unable to determine free port on host "${host}".`));
        });
        return;
      }

      const boundPort = address.port;
      server.close((closeError?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        server.removeAllListeners();
        if (closeError !== undefined) {
          reject(closeError);
          return;
        }
        resolve(boundPort);
      });
    });
  });
}

/**
 * Verifies that an explicit TCP port on `host` is neither accepting connections
 * (including wildcard `0.0.0.0` / `::` listeners) nor exclusively bound.
 */
export async function assertPortAvailable(
  port: number,
  host: string = '127.0.0.1',
): Promise<void> {
  validatePort(port);

  if (await isPortAcceptingConnections(port, host)) {
    throw createPortInUseError(port, host);
  }

  await bindAndReleasePort(port, host);
}

/** Finds an available ephemeral TCP port on the given loopback host. */
export async function findFreePort(host: string = '127.0.0.1'): Promise<number> {
  for (let attempt = 0; attempt < MAX_FREE_PORT_ATTEMPTS; attempt += 1) {
    const port = await bindAndReleasePort(0, host);
    if (!(await isPortAcceptingConnections(port, host))) {
      return port;
    }
  }

  throw new Error(
    `Unable to find an unoccupied ephemeral port on host "${host}" after ${MAX_FREE_PORT_ATTEMPTS} attempts.`,
  );
}
