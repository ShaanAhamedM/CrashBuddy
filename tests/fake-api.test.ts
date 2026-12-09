import { afterEach, describe, expect, it } from 'vitest';
import {
  FAKE_API_FAULTS,
  SLOW_FAULT_DELAY_MS,
  startFakeApi,
  type FakeApiHandle,
} from '../src/services/fake-api.js';

let running: FakeApiHandle | undefined;

async function start(options?: Parameters<typeof startFakeApi>[0]): Promise<FakeApiHandle> {
  running = await startFakeApi(options);
  return running;
}

afterEach(async () => {
  await running?.stop();
  running = undefined;
});

describe('fake api', () => {
  it('listens on this machine only and answers {"ok":true} by default', async () => {
    const api = await start();
    expect(api.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const response = await fetch(`${api.url}/charges`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ ok: true });
  });

  it('answers with the reply the project asked for', async () => {
    const api = await start({ reply: { id: 'ch_1', paid: true } });
    expect(await (await fetch(api.url)).json()).toEqual({ id: 'ch_1', paid: true });
  });

  it('remembers what was asked, without the query string', async () => {
    const api = await start();
    await fetch(`${api.url}/v1/charges?key=abc123`, { method: 'POST', body: 'amount=5' });
    await fetch(`${api.url}/v1/customers`);
    expect(api.requestCount()).toBe(2);
    expect(api.recentRequests()).toEqual([
      { method: 'POST', path: '/v1/charges' },
      { method: 'GET', path: '/v1/customers' },
    ]);
  });

  it('keeps only the most recent requests but counts them all', async () => {
    const api = await start();
    for (let index = 0; index < 55; index += 1) {
      await fetch(`${api.url}/r${String(index)}`);
    }
    expect(api.requestCount()).toBe(55);
    const recent = api.recentRequests();
    expect(recent).toHaveLength(50);
    expect(recent[0]?.path).toBe('/r5');
    expect(recent.at(-1)?.path).toBe('/r54');
  });

  it('can answer 500', async () => {
    const api = await start();
    api.setFault('error-500');
    const response = await fetch(api.url);
    expect(response.status).toBe(500);
  });

  it('can answer 429 and says when to retry', async () => {
    const api = await start();
    api.setFault('error-429');
    const response = await fetch(api.url);
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBe('1');
  });

  it('can answer 200 with a body that is not JSON', async () => {
    const api = await start();
    api.setFault('garbage');
    const response = await fetch(api.url);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const text = await response.text();
    expect(() => JSON.parse(text) as unknown).toThrow();
  });

  it('can answer 200 with nothing in it', async () => {
    const api = await start();
    api.setFault('empty');
    const response = await fetch(api.url);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
  });

  it('can drop the connection without an answer', async () => {
    const api = await start();
    api.setFault('reset');
    await expect(fetch(api.url)).rejects.toThrow();
  });

  it('can answer slowly, and then answers normally', async () => {
    const api = await start({ slowDelayMs: 200 });
    api.setFault('slow');
    const startedAt = performance.now();
    const response = await fetch(api.url);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(180);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it('uses an 8 second delay for the slow fault unless told otherwise', () => {
    expect(SLOW_FAULT_DELAY_MS).toBe(8_000);
  });

  it('can stay silent, and stopping does not wait for the silent request', async () => {
    const api = await start();
    api.setFault('hang');
    const pending = fetch(api.url, { signal: AbortSignal.timeout(300) });
    await expect(pending).rejects.toThrow();

    const hanging = fetch(api.url).catch((error: unknown) => error);
    const stoppedAt = performance.now();
    await api.stop();
    running = undefined;
    expect(performance.now() - stoppedAt).toBeLessThan(2_000);
    expect(await hanging).toBeInstanceOf(Error);
  });

  it('goes back to normal when the fault is cleared', async () => {
    const api = await start();
    api.setFault('error-500');
    expect((await fetch(api.url)).status).toBe(500);
    api.setFault(undefined);
    expect((await fetch(api.url)).status).toBe(200);
  });

  it('lists every fault it can produce', () => {
    expect(FAKE_API_FAULTS).toEqual([
      'error-500',
      'error-429',
      'reset',
      'garbage',
      'empty',
      'slow',
      'hang',
    ]);
  });

  it('refuses connections after it is stopped', async () => {
    const api = await start();
    const { url } = api;
    await api.stop();
    running = undefined;
    await expect(fetch(url)).rejects.toThrow();
  });
});
