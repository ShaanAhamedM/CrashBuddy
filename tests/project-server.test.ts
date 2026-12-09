import { mkdir, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findFreePort } from '../src/harness/port.js';
import { startProjectServer, type ProjectServerHandle } from '../src/harness/project-server.js';
import type { StartPlan } from '../src/harness/start-plan.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const running: ProjectServerHandle[] = [];

afterEach(async () => {
  while (running.length > 0) {
    await running.pop()?.stop();
  }
  await cleanupTempDirs();
});

function rawGet(
  port: number,
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string; type: string }> {
  return new Promise((resolve, reject) => {
    // `request` is used instead of fetch so odd paths like /../ are sent exactly as written.
    const req = request({ host: '127.0.0.1', port, path, method, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          type: String(res.headers['content-type'] ?? ''),
        });
      });
    });
    req.once('error', reject);
    req.end();
  });
}

function processPlan(port: number, script: string): StartPlan {
  return {
    kind: 'process',
    source: 'config',
    label: 'test app',
    command: process.execPath,
    args: ['-e', script],
    cwdRel: '',
    env: { PORT: String(port) },
    port,
  };
}

const HELLO_SERVER =
  "require('http').createServer((q,s)=>{console.log('hit '+q.url);s.end('hello from app')}).listen(process.env.PORT,'127.0.0.1')";

describe('startProjectServer with a real process', () => {
  it('starts the app, waits for it to answer, captures its logs and stops the whole process', async () => {
    const rootDir = await createTempDir();
    const port = await findFreePort();
    const server = await startProjectServer({
      rootDir,
      plan: processPlan(port, HELLO_SERVER),
      startupTimeoutMs: 15_000,
    });
    running.push(server);

    expect(server.url).toBe(`http://127.0.0.1:${String(port)}`);
    expect((await rawGet(port, '/x')).body).toBe('hello from app');
    await new Promise((resolve) => setTimeout(resolve, 200));
    server.logs.flush();
    expect(server.logs.getLines().some((entry) => entry.line.includes('hit /x'))).toBe(true);

    await server.stop();
    await expect(rawGet(port, '/')).rejects.toThrow();
  });

  it('reports the app output when it exits before answering', async () => {
    const rootDir = await createTempDir();
    const port = await findFreePort();
    const failure = await startProjectServer({
      rootDir,
      plan: processPlan(port, "console.error('boom: cannot connect to database'); process.exit(3)"),
      startupTimeoutMs: 10_000,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).toContain('test app server exited early');
    expect(message).toContain('boom: cannot connect to database');
  });

  it('gives a friendly message when the program is not installed', async () => {
    const rootDir = await createTempDir();
    const port = await findFreePort();
    const failure = await startProjectServer({
      rootDir,
      plan: { ...processPlan(port, ''), command: 'crashbuddy-no-such-program-xyz', args: [] },
      startupTimeoutMs: 5_000,
    }).catch((error: unknown) => error);

    expect((failure as Error).message).toContain('Is it installed and on your PATH');
    expect((failure as Error).message).toContain('--url');
  });

  it('stops the process and times out when the app never listens', async () => {
    const rootDir = await createTempDir();
    const port = await findFreePort();
    const startedAt = Date.now();
    const failure = await startProjectServer({
      rootDir,
      plan: processPlan(port, 'setInterval(() => {}, 1000)'),
      startupTimeoutMs: 1_200,
    }).catch((error: unknown) => error);

    expect((failure as Error).message).toContain('Timed out');
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('stops waiting when the audit is cancelled', async () => {
    const rootDir = await createTempDir();
    const port = await findFreePort();
    const controller = new AbortController();
    const pending = startProjectServer({
      rootDir,
      plan: processPlan(port, 'setInterval(() => {}, 1000)'),
      startupTimeoutMs: 30_000,
      signal: controller.signal,
    }).catch((error: unknown) => error);
    setTimeout(() => controller.abort(new Error('user cancelled')), 300);
    const failure = await pending;
    expect((failure as Error).message).toContain('user cancelled');
  });
});

describe('static file server', () => {
  async function serveFolder(
    files: Record<string, string>,
  ): Promise<{ port: number; root: string }> {
    const root = await createTempDir();
    await writeFixtureFiles(root, files);
    const port = await findFreePort();
    const server = await startProjectServer({
      rootDir: root,
      plan: {
        kind: 'static',
        source: 'static',
        label: 'static file server',
        command: '',
        args: [],
        cwdRel: '',
        env: {},
        port,
      },
    });
    running.push(server);
    return { port, root };
  }

  it('serves files, folder index pages and the right content types', async () => {
    const { port } = await serveFolder({
      'index.html': '<h1>home</h1>',
      'about/index.html': '<h1>about</h1>',
      'css/site.css': 'a{}',
    });
    expect(await rawGet(port, '/')).toMatchObject({ status: 200, body: '<h1>home</h1>' });
    expect((await rawGet(port, '/about/')).body).toBe('<h1>about</h1>');
    expect((await rawGet(port, '/css/site.css')).type).toContain('text/css');
    expect((await rawGet(port, '/nope.html')).status).toBe(404);
    expect((await rawGet(port, '/', 'HEAD')).body).toBe('');
    expect((await rawGet(port, '/', 'POST')).status).toBe(405);
  });

  it('never serves anything outside the folder, even through encoded dots or symlinks', async () => {
    const outside = await createTempDir();
    await writeFixtureFiles(outside, { 'secret.txt': 'TOP-SECRET' });
    const { port, root } = await serveFolder({ 'index.html': 'ok' });

    for (const path of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%00']) {
      const result = await rawGet(port, path);
      expect(result.body).not.toContain('TOP-SECRET');
    }

    await mkdir(join(root, 'sub'));
    let linked = true;
    try {
      await symlink(join(outside, 'secret.txt'), join(root, 'sub', 'link.txt'));
    } catch {
      linked = false; // Symlinks need extra rights on some Windows setups.
    }
    if (linked) {
      const result = await rawGet(port, '/sub/link.txt');
      expect(result.status).toBe(404);
      expect(result.body).not.toContain('TOP-SECRET');
    }
  });
});
