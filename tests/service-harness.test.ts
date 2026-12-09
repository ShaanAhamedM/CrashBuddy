import { createServer, connect, type AddressInfo, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startServices, type ServiceHarness } from '../src/services/service-harness.js';

let harness: ServiceHarness | undefined;
let echo: Server | undefined;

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
  echo = server;
  return (server.address() as AddressInfo).port;
}

function echoOnce(port: number, text: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.setTimeout(2_000, () => {
      socket.destroy();
      reject(new Error('timed out'));
    });
    socket.once('error', reject);
    socket.once('data', (chunk: Buffer) => {
      socket.destroy();
      resolve(chunk.toString());
    });
    socket.once('connect', () => {
      socket.write(text);
    });
  });
}

afterEach(async () => {
  await harness?.stop();
  harness = undefined;
  await new Promise<void>((resolve) => {
    if (echo === undefined) {
      resolve();
      return;
    }
    echo.close(() => {
      resolve();
    });
    echo = undefined;
  });
});

describe('service harness: fake api', () => {
  it('gives the app the fake address, with the path added', async () => {
    harness = await startServices(
      [{ kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL', path: '/v1' }],
      {},
    );
    const address = harness.env['PAYMENTS_URL'] ?? '';
    expect(address).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(harness.notes).toEqual([]);
    expect((await fetch(`${address}/charges`)).status).toBe(200);
  });

  it('counts use and can be broken and fixed', async () => {
    harness = await startServices(
      [{ kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' }],
      {},
    );
    const service = harness.services[0];
    const address = harness.env['PAYMENTS_URL'] ?? '';
    expect(service?.kind).toBe('fake-api');
    expect(service?.usage()).toBe(0);

    await service?.breakIt('error-500');
    expect((await fetch(address)).status).toBe(500);
    expect(service?.usage()).toBe(1);

    await service?.fix();
    expect((await fetch(address)).status).toBe(200);
    expect(service?.usage()).toBe(2);
  });

  it('answers with the reply from the settings', async () => {
    harness = await startServices(
      [{ kind: 'fake-api', name: 'mail', env: 'MAIL_URL', reply: { queued: true } }],
      {},
    );
    expect(await (await fetch(harness.env['MAIL_URL'] ?? '')).json()).toEqual({ queued: true });
  });

  it('refuses a fault name it does not know', async () => {
    harness = await startServices(
      [{ kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' }],
      {},
    );
    await expect(harness.services[0]?.breakIt('down')).rejects.toThrow('no fault called "down"');
  });

  it('lists the faults the fake can produce', async () => {
    harness = await startServices(
      [{ kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' }],
      {},
    );
    expect(harness.services[0]?.faults).toContain('error-500');
    expect(harness.services[0]?.faults).toContain('hang');
  });
});

describe('service harness: proxy', () => {
  it('points the app at a proxy in front of the real address and keeps the rest of the string', async () => {
    const port = await startEcho();
    harness = await startServices([{ kind: 'proxy', name: 'cache', env: 'CACHE_URL' }], {
      CACHE_URL: `redis://user:pw@localhost:${String(port)}/2`,
    });
    const address = harness.env['CACHE_URL'] ?? '';
    expect(address).toMatch(/^redis:\/\/user:pw@127\.0\.0\.1:\d+\/2$/);
    const proxyPort = Number(new URL(address).port);
    expect(proxyPort).not.toBe(port);
    expect(await echoOnce(proxyPort, 'ping')).toBe('ping');
  });

  it('counts use, can be cut and can be put back', async () => {
    const port = await startEcho();
    harness = await startServices([{ kind: 'proxy', name: 'cache', env: 'CACHE_URL' }], {
      CACHE_URL: `redis://127.0.0.1:${String(port)}`,
    });
    const service = harness.services[0];
    const proxyPort = Number(new URL(harness.env['CACHE_URL'] ?? '').port);
    expect(service?.usage()).toBe(0);

    expect(await echoOnce(proxyPort, 'one')).toBe('one');
    expect(service?.usage()).toBeGreaterThan(0);

    await service?.breakIt('down');
    await expect(echoOnce(proxyPort, 'two')).rejects.toThrow();

    await service?.fix();
    expect(await echoOnce(proxyPort, 'three')).toBe('three');
  });

  it('leaves the service out, with a note, when the variable is not set', async () => {
    harness = await startServices([{ kind: 'proxy', name: 'database', env: 'DATABASE_URL' }], {});
    expect(harness.services).toEqual([]);
    expect(harness.env).toEqual({});
    expect(harness.notes).toHaveLength(1);
    expect(harness.notes[0]).toContain('"database" was left out');
    expect(harness.notes[0]).toContain('DATABASE_URL is not set');
  });

  it('leaves the service out when the address is on another machine, without printing it', async () => {
    harness = await startServices([{ kind: 'proxy', name: 'database', env: 'DATABASE_URL' }], {
      DATABASE_URL: 'postgres://app:hunter2@db.internal.example:5432/app',
    });
    expect(harness.services).toEqual([]);
    expect(harness.notes[0]).toContain('another machine');
    expect(JSON.stringify(harness.notes)).not.toContain('hunter2');
    expect(JSON.stringify(harness.notes)).not.toContain('db.internal.example');
  });

  it('keeps the other services when one is left out', async () => {
    harness = await startServices(
      [
        { kind: 'proxy', name: 'database', env: 'DATABASE_URL' },
        { kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' },
      ],
      {},
    );
    expect(harness.services.map((service) => service.name)).toEqual(['payments']);
    expect(harness.notes).toHaveLength(1);
  });
});

describe('service harness: stopping', () => {
  it('stops every service', async () => {
    const port = await startEcho();
    const started = await startServices(
      [
        { kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' },
        { kind: 'proxy', name: 'cache', env: 'CACHE_URL' },
      ],
      { CACHE_URL: `redis://localhost:${String(port)}` },
    );
    const fakeAddress = started.env['PAYMENTS_URL'] ?? '';
    const proxyPort = Number(new URL(started.env['CACHE_URL'] ?? '').port);
    await started.stop();

    await expect(fetch(fakeAddress)).rejects.toThrow();
    await expect(echoOnce(proxyPort, 'x')).rejects.toThrow();
  });
});
