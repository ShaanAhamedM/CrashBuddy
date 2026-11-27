import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const tempDirs: string[] = [];

async function waitForCondition(predicate: () => boolean, timeoutMs: number = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('startNextJsServer', () => {
  it('fails clearly when target project dependencies are not installed', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'crashtest-no-next-'));
    tempDirs.push(emptyDir);

    await expect(startNextJsServer({ rootDir: emptyDir })).rejects.toThrowError(/npm install/);
  });

  it(
    'starts victim-app in production mode, captures runtime 500 errors, and stops cleanly',
    async () => {
      let server: NextJsServerHandle | undefined;

      try {
        server = await startNextJsServer({
          rootDir: VICTIM_APP_DIR,
          startupTimeoutMs: 30_000,
        });

        expect(server.url).toBe(`http://127.0.0.1:${server.port}`);

        const homeResponse = await fetch(`${server.url}/`);
        expect(homeResponse.status).toBe(200);
        const homeHtml = await homeResponse.text();
        expect(homeHtml).toContain('CrashTest Victim App');

        const feedbackResponse = await fetch(`${server.url}/api/feedback`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{bad-json',
        });
        expect(feedbackResponse.status).toBe(500);

        const feedbackPayload = (await feedbackResponse.json()) as {
          error?: string;
          stack?: string;
        };
        expect(feedbackPayload.error).toBeDefined();
        expect(feedbackPayload.stack).toBeDefined();

        const logs = server.logs;
        await waitForCondition(
          () => logs.getStderr().length > 0 && logs.getCrashIndicators().length > 0,
        );

        expect(logs.getLines().length).toBeGreaterThan(0);
        expect(logs.getStderr().length).toBeGreaterThan(0);
        expect(logs.getCrashIndicators().length).toBeGreaterThan(0);

        const stoppedUrl = server.url;
        await server.stop();
        await server.stop();

        await expect(fetch(`${stoppedUrl}/`)).rejects.toThrow();
      } finally {
        if (server !== undefined) {
          await server.stop();
        }
      }
    },
    60_000,
  );
});
