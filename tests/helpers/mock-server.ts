import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';

export type MockHttpHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

export interface MockHttpServerHandle {
  readonly server: Server;
  readonly url: string;
}

const activeMockServers: Server[] = [];

/** Registers a manually constructed HTTP server to be closed by `cleanupMockServers()`. */
export function trackMockServer(server: Server): void {
  activeMockServers.push(server);
}

/** Starts an ephemeral loopback HTTP mock server on `127.0.0.1:0` and tracks it for cleanup. */
export async function startMockServer(handler: MockHttpHandler): Promise<MockHttpServerHandle> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  activeMockServers.push(server);

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        rejectPort(new Error('Expected TCP server address'));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return { server, url: `http://127.0.0.1:${String(port)}` };
}

/** Closes all tracked loopback HTTP mock servers cleanly. */
export async function cleanupMockServers(): Promise<void> {
  while (activeMockServers.length > 0) {
    const server = activeMockServers.pop();
    if (server !== undefined && server.listening) {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
        server.closeAllConnections();
      });
    }
  }
}
