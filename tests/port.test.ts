import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { assertPortAvailable, findFreePort, validatePort } from '../src/harness/port.js';

const openServers: Server[] = [];

async function listenTempServer(host: string): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    openServers.push(server);
    server.once('error', reject);
    server.listen(0, host, () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        reject(new Error('Expected TCP address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server !== undefined && server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }
});

describe('port utilities', () => {
  it('validates TCP port numbers strictly', () => {
    expect(() => validatePort(1)).not.toThrow();
    expect(() => validatePort(65535)).not.toThrow();
    expect(() => validatePort(0)).toThrowError(RangeError);
    expect(() => validatePort(-1)).toThrowError(RangeError);
    expect(() => validatePort(65536)).toThrowError(RangeError);
    expect(() => validatePort(3000.5)).toThrowError(RangeError);
    expect(() => validatePort(Number.NaN)).toThrowError(RangeError);
  });

  it('returns an available TCP port on 127.0.0.1 that can be bound', async () => {
    const port = await findFreePort('127.0.0.1');
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThanOrEqual(1);
    expect(port).toBeLessThanOrEqual(65535);

    await expect(assertPortAvailable(port, '127.0.0.1')).resolves.toBeUndefined();

    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      openServers.push(server);
      server.once('error', reject);
      server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
        resolve();
      });
    });
  });

  it('rejects explicit ports already bound on 127.0.0.1, 0.0.0.0, or ::', async () => {
    const loopbackPort = await listenTempServer('127.0.0.1');
    await expect(assertPortAvailable(loopbackPort, '127.0.0.1')).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });

    const anyV4Port = await listenTempServer('0.0.0.0');
    await expect(assertPortAvailable(anyV4Port, '127.0.0.1')).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });

    const anyV6Port = await listenTempServer('::');
    await expect(assertPortAvailable(anyV6Port, '127.0.0.1')).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
  });
});
