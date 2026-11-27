import { createServer } from 'node:net';

/** Finds an available ephemeral TCP port on the given loopback host. */
export async function findFreePort(host: string = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();

    server.once('error', (error: Error) => {
      reject(error);
    });

    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address !== 'object') {
        server.close(() => {
          reject(new Error(`Unable to determine free port on host "${host}".`));
        });
        return;
      }

      const { port } = address;
      server.close((closeError?: Error) => {
        if (closeError !== undefined) {
          reject(closeError);
          return;
        }
        resolve(port);
      });
    });
  });
}
