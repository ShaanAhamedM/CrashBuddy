import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { planProxy } from '../src/services/connection-url.js';
import {
  PROXY_FAULTS,
  PROXY_SLOW_DELAY_MS,
  startTcpProxy,
  type TcpProxyHandle,
} from '../src/services/tcp-proxy.js';

let echoServer: Server | undefined;
let proxy: TcpProxyHandle | undefined;
const openClients: Socket[] = [];

/** A stand-in "database" that repeats whatever it is sent. */
async function startEcho(): Promise<number> {
  const server = createServer((socket) => {
    socket.on('error', () => {
      // A dropped test connection is expected here.
    });
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  echoServer = server;
  return (server.address() as AddressInfo).port;
}

async function startProxyForEcho(slowDelayMs?: number): Promise<TcpProxyHandle> {
  const echoPort = await startEcho();
  proxy = await startTcpProxy({
    target: { host: '127.0.0.1', port: echoPort },
    ...(slowDelayMs !== undefined ? { slowDelayMs } : {}),
  });
  return proxy;
}

function open(port: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    openClients.push(socket);
    socket.once('error', reject);
    socket.once('connect', () => {
      socket.off('error', reject);
      socket.on('error', () => {
        // Later errors show up as a close; the tests look at that.
      });
      resolve(socket);
    });
  });
}

function nextData(socket: Socket, timeoutMs = 2_000): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('no data arrived in time'));
    }, timeoutMs);
    socket.once('data', (chunk: Buffer) => {
      clearTimeout(timer);
      resolve(chunk.toString());
    });
  });
}

function closed(socket: Socket, timeoutMs = 2_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      reject(new Error('the connection stayed open'));
    }, timeoutMs);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

afterEach(async () => {
  for (const socket of openClients.splice(0)) {
    socket.destroy();
  }
  await proxy?.stop();
  proxy = undefined;
  await new Promise<void>((resolve) => {
    if (echoServer === undefined) {
      resolve();
      return;
    }
    echoServer.close(() => {
      resolve();
    });
    echoServer = undefined;
  });
});

describe('tcp proxy', () => {
  it('carries bytes to the real service and back unchanged', async () => {
    const handle = await startProxyForEcho();
    const client = await open(handle.port);
    client.write('hello database');
    expect(await nextData(client)).toBe('hello database');
  });

  it('counts what it carries in both directions', async () => {
    const handle = await startProxyForEcho();
    expect(handle.carried()).toBe(0);
    const client = await open(handle.port);
    client.write('ping');
    await nextData(client);
    expect(handle.carried()).toBe(2);
  });

  it('refuses new connections and drops open ones while it is down', async () => {
    const handle = await startProxyForEcho();
    const client = await open(handle.port);
    client.write('one');
    await nextData(client);

    await handle.setFault('down');
    await closed(client);
    await expect(open(handle.port)).rejects.toThrow();
  });

  it('comes back on the same port when the fault is cleared', async () => {
    const handle = await startProxyForEcho();
    const portBefore = handle.port;
    await handle.setFault('down');
    await handle.setFault(undefined);

    expect(handle.port).toBe(portBefore);
    const client = await open(portBefore);
    client.write('back again');
    expect(await nextData(client)).toBe('back again');
  });

  it('can go down and up several times in a row', async () => {
    const handle = await startProxyForEcho();
    for (let round = 0; round < 3; round += 1) {
      await handle.setFault('down');
      await expect(open(handle.port)).rejects.toThrow();
      await handle.setFault(undefined);
      const client = await open(handle.port);
      client.write(`round ${String(round)}`);
      expect(await nextData(client)).toBe(`round ${String(round)}`);
      client.destroy();
    }
  });

  it('holds data back while it is slow, in both directions', async () => {
    const handle = await startProxyForEcho(150);
    const client = await open(handle.port);
    await handle.setFault('slow');
    const startedAt = performance.now();
    client.write('slowly');
    expect(await nextData(client)).toBe('slowly');
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(280);
  });

  it('is fast again after the slow fault is cleared', async () => {
    const handle = await startProxyForEcho(400);
    await handle.setFault('slow');
    await handle.setFault(undefined);
    const client = await open(handle.port);
    const startedAt = performance.now();
    client.write('quick');
    await nextData(client);
    expect(performance.now() - startedAt).toBeLessThan(300);
  });

  it('closes the app side when the real service is not there', async () => {
    const echoPort = await startEcho();
    await new Promise<void>((resolve) => {
      echoServer?.close(() => {
        resolve();
      });
    });
    proxy = await startTcpProxy({ target: { host: '127.0.0.1', port: echoPort } });
    const client = await open(proxy.port);
    await closed(client);
  });

  it('stops without waiting for open connections', async () => {
    const handle = await startProxyForEcho();
    const client = await open(handle.port);
    const stoppedAt = performance.now();
    await handle.stop();
    proxy = undefined;
    await closed(client);
    expect(performance.now() - stoppedAt).toBeLessThan(2_000);
  });

  it('lists its faults and uses a 3 second slow delay unless told otherwise', () => {
    expect(PROXY_FAULTS).toEqual(['down', 'slow']);
    expect(PROXY_SLOW_DELAY_MS).toBe(3_000);
  });
});

describe('planProxy', () => {
  it('finds the real address and rewrites the string to point at the proxy', () => {
    const plan = planProxy('postgres://app:p%40ss@localhost:5432/shop?sslmode=disable');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.target).toEqual({ host: 'localhost', port: 5432 });
    expect(plan.addressVia(40123)).toBe(
      'postgres://app:p%40ss@127.0.0.1:40123/shop?sslmode=disable',
    );
  });

  it('knows the usual port when the string leaves it out', () => {
    const cases: readonly (readonly [string, number])[] = [
      ['postgres://localhost/db', 5432],
      ['postgresql://localhost/db', 5432],
      ['mysql://localhost/db', 3306],
      ['redis://localhost', 6379],
      ['mongodb://localhost/db', 27017],
      ['amqp://localhost', 5672],
    ];
    for (const [address, port] of cases) {
      const plan = planProxy(address);
      expect(plan.ok && plan.target.port).toBe(port);
    }
  });

  it('accepts only addresses on this machine', () => {
    for (const address of [
      'redis://127.0.0.1:6379',
      'redis://127.0.0.5:6379',
      'redis://LOCALHOST:6379',
      'redis://[::1]:6379',
    ]) {
      expect(planProxy(address).ok).toBe(true);
    }
    const remote = planProxy('postgres://u:secretpw@db.example.com:5432/app');
    expect(remote.ok).toBe(false);
    expect(!remote.ok && remote.reason).toContain('another machine');
  });

  it('keeps the connection string, and so the password, out of its reasons', () => {
    for (const address of [
      'postgres://u:secretpw@db.example.com:5432/app',
      'mongodb://u:secretpw@h1:27017,h2:27017/app',
      'rediss://:secretpw@localhost:6380',
      'nonsense secretpw',
    ]) {
      const plan = planProxy(address);
      expect(plan.ok).toBe(false);
      expect(JSON.stringify(plan)).not.toContain('secretpw');
    }
  });

  it('refuses encrypted, lookup, web and multi-server addresses with a reason', () => {
    const reasonFor = (address: string): string => {
      const plan = planProxy(address);
      return plan.ok ? '' : plan.reason;
    };
    expect(reasonFor('rediss://localhost:6380')).toContain('encrypted');
    expect(reasonFor('amqps://localhost:5671')).toContain('encrypted');
    expect(reasonFor('mongodb+srv://localhost/app')).toContain('mongodb+srv');
    expect(reasonFor('https://localhost:3000')).toContain('fake-api');
    expect(reasonFor('mongodb://localhost:27017,localhost:27018/app')).toContain('more than one');
    expect(reasonFor('mongodb://u:p@h1,h2/app')).toContain('more than one');
    expect(reasonFor('not a url')).toContain('not a connection address');
  });

  it('refuses a string with no port that it has no usual port for', () => {
    const plan = planProxy('custom://localhost/db');
    expect(plan.ok).toBe(false);
    expect(!plan.ok && plan.reason).toContain('no port');
  });
});
