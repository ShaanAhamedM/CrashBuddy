import { connect } from 'node:net';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startStaticServer, type StaticServerHandle } from '../src/harness/static-server.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const running: StaticServerHandle[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) {
    await server.stop();
  }
  await cleanupTempDirs();
});

async function serve(files: Record<string, string>): Promise<StaticServerHandle> {
  const dir = await createTempDir();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), content, 'utf8');
  }
  // Port 0 is not accepted by the handle's url, so pick a free one the simple way.
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = await startStaticServer({ rootDir: dir, port });
  running.push(server);
  return server;
}

describe('static server', () => {
  it('serves files and folder indexes with the right type, and answers HEAD without a body', async () => {
    const server = await serve({ 'index.html': '<h1>hi</h1>', 'css/a.css': 'a{}' });
    const home = await fetch(`${server.url}/`);
    expect(home.status).toBe(200);
    expect(home.headers.get('content-type')).toContain('text/html');
    expect(await home.text()).toBe('<h1>hi</h1>');
    expect((await fetch(`${server.url}/css/a.css`)).headers.get('content-type')).toContain(
      'text/css',
    );
    const head = await fetch(`${server.url}/`, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe('');
  });

  it('refuses writes, missing files and paths that climb out of the folder', async () => {
    const server = await serve({ 'index.html': 'x' });
    expect((await fetch(`${server.url}/`, { method: 'POST' })).status).toBe(405);
    expect((await fetch(`${server.url}/nope.html`)).status).toBe(404);
    expect((await fetch(`${server.url}/%2e%2e/%2e%2e/etc/passwd`)).status).toBe(404);
    expect((await fetch(`${server.url}/%00`)).status).toBe(400);
  });

  it('keeps working after many downloads are abandoned half way', async () => {
    const big = 'x'.repeat(6 * 1024 * 1024);
    const server = await serve({ 'index.html': 'ok', 'big.txt': big });
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await new Promise<void>((done) => {
        const socket = connect(server.port, '127.0.0.1', () => {
          socket.write('GET /big.txt HTTP/1.1\r\nhost: x\r\n\r\n');
        });
        socket.once('data', () => {
          socket.destroy();
          done();
        });
        socket.once('error', () => done());
      });
    }
    const after = await fetch(`${server.url}/`);
    expect(await after.text()).toBe('ok');
    const full = await fetch(`${server.url}/big.txt`);
    expect((await full.text()).length).toBe(big.length);
  });
});
