import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { ensureNextProductionBuild, resolveNextCommand } from '../src/harness/next-build.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { getActiveManagedProcessCount } from '../src/harness/process-tree.js';
import { isPlainRecord } from './helpers/json.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const tempDirs: string[] = [];
const activeHttpServers: HttpServer[] = [];

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return error instanceof Error && 'code' in error && error.code !== 'ESRCH';
  }
}

async function createSyntheticNextProject(
  prefix: string,
  nextScriptBody: string,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  const pkgPath = join(dir, 'node_modules', 'next', 'package.json');
  const cliPath = join(dir, 'node_modules', 'next', 'dist', 'bin', 'next');
  await mkdir(dirname(cliPath), { recursive: true });
  await writeFile(
    pkgPath,
    JSON.stringify({ name: 'next', version: '16.0.0', bin: { next: './dist/bin/next' } }),
    'utf8',
  );
  await writeFile(cliPath, nextScriptBody, 'utf8');
  return dir;
}

async function waitForCondition(predicate: () => boolean, timeoutMs: number = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
  }
}

afterEach(async () => {
  while (activeHttpServers.length > 0) {
    const server = activeHttpServers.pop();
    if (server !== undefined && server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('resolveNextCommand and ensureNextProductionBuild', () => {
  it('resolves the JS entrypoint directly without a shell and rejects path-traversal bin entries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'crashbuddy-traversal-'));
    tempDirs.push(root);
    const nextPkgDir = join(root, 'node_modules', 'next');
    await mkdir(nextPkgDir, { recursive: true });
    await writeFile(join(root, 'evil.js'), 'console.log("pwned");\n', 'utf8');
    await writeFile(
      join(nextPkgDir, 'package.json'),
      JSON.stringify({ name: 'next', bin: { next: '../../evil.js' } }),
      'utf8',
    );

    await expect(resolveNextCommand(root)).rejects.toThrowError(/npm install/);
  });

  it('walks up parent directories for hoisted monorepos while preferring project-local next when present', async () => {
    const monorepoRoot = await createSyntheticNextProject('crashbuddy-monorepo-', 'process.exit(0);\n');
    const hoistedEntry = join(monorepoRoot, 'node_modules', 'next', 'dist', 'bin', 'next');
    const workspaceApp = join(monorepoRoot, 'apps', 'storefront');
    await mkdir(workspaceApp, { recursive: true });

    const hoistedResolved = await resolveNextCommand(workspaceApp);
    expect(hoistedResolved).toEqual({
      command: process.execPath,
      baseArgs: [hoistedEntry],
      entryPath: hoistedEntry,
    });

    // When the workspace app also has its own node_modules/next, project-local takes precedence.
    const localCli = join(workspaceApp, 'node_modules', 'next', 'dist', 'bin', 'next');
    await mkdir(dirname(localCli), { recursive: true });
    await writeFile(
      join(workspaceApp, 'node_modules', 'next', 'package.json'),
      JSON.stringify({ name: 'next', version: '16.1.0', bin: './dist/bin/next' }),
      'utf8',
    );
    await writeFile(localCli, 'process.exit(0);\n', 'utf8');

    const localResolved = await resolveNextCommand(workspaceApp);
    expect(localResolved).toEqual({
      command: process.execPath,
      baseArgs: [localCli],
      entryPath: localCli,
    });
  });

  it('enforces buildTimeoutMs and terminates hung build processes cleanly', async () => {
    const root = await createSyntheticNextProject(
      'crashbuddy-build-timeout-',
      'if (process.argv[2] === "build") { process.stderr.write("still building...\\n"); setInterval(() => {}, 1000); }',
    );
    const nextCommand = await resolveNextCommand(root);
    const logs = new ServerLogSpy();

    await expect(
      ensureNextProductionBuild({
        rootDir: root,
        nextCommand,
        forceBuild: true,
        logs,
        buildTimeoutMs: 250,
      }),
    ).rejects.toThrowError(/timed out after 250ms/);

    expect(getActiveManagedProcessCount()).toBe(0);
  });
});

describe('startNextJsServer', () => {
  it('validates port and timeout options upfront', async () => {
    await expect(startNextJsServer({ rootDir: VICTIM_APP_DIR, port: 0 })).rejects.toThrowError(
      RangeError,
    );
    await expect(startNextJsServer({ rootDir: VICTIM_APP_DIR, port: 70000 })).rejects.toThrowError(
      RangeError,
    );
    await expect(
      startNextJsServer({ rootDir: VICTIM_APP_DIR, port: Number.NaN }),
    ).rejects.toThrowError(RangeError);
    await expect(
      startNextJsServer({ rootDir: VICTIM_APP_DIR, startupTimeoutMs: 0 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      startNextJsServer({ rootDir: VICTIM_APP_DIR, startupTimeoutMs: -5 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      startNextJsServer({ rootDir: VICTIM_APP_DIR, buildTimeoutMs: 0 }),
    ).rejects.toThrowError(RangeError);
  });

  it('fails clearly when target project dependencies are not installed', async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), 'crashbuddy-no-next-'));
    tempDirs.push(emptyDir);

    await expect(startNextJsServer({ rootDir: emptyDir })).rejects.toThrowError(/npm install/);
  });

  it('rejects an explicit port already occupied by another server instead of reporting the foreign server ready', async () => {
    const foreign = createHttpServer((_req, res) => {
      res.writeHead(200);
      res.end('foreign server');
    });
    activeHttpServers.push(foreign);

    const occupiedPort = await new Promise<number>((resolvePort, rejectPort) => {
      foreign.once('error', rejectPort);
      foreign.listen(0, '127.0.0.1', () => {
        const addr = foreign.address();
        if (addr === null || typeof addr !== 'object') {
          rejectPort(new Error('Expected TCP address'));
          return;
        }
        resolvePort(addr.port);
      });
    });

    const project = await createSyntheticNextProject(
      'crashbuddy-occupied-port-',
      'process.exit(1);',
    );
    await mkdir(join(project, '.next'), { recursive: true });
    await writeFile(join(project, '.next', 'BUILD_ID'), 'build-id\n', 'utf8');

    await expect(
      startNextJsServer({
        rootDir: project,
        port: occupiedPort,
        startupTimeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });

  it('runs build and start safely inside directories containing spaces and shell metacharacters without polluting runtime logs', async () => {
    const script = [
      "const { mkdirSync, writeFileSync } = require('node:fs');",
      "const { createServer } = require('node:http');",
      'const cmd = process.argv[2];',
      'if (cmd === "build") {',
      '  console.error("Error: build-time diagnostic should stay out of runtime logs");',
      '  mkdirSync(".next", { recursive: true });',
      '  writeFileSync(".next/BUILD_ID", "synthetic-build");',
      '  process.exit(0);',
      '}',
      'if (cmd === "start") {',
      '  const portIdx = process.argv.indexOf("-p");',
      '  const port = Number(process.argv[portIdx + 1]);',
      '  const server = createServer((_req, res) => { res.writeHead(200); res.end("ok"); });',
      '  server.listen(port, "127.0.0.1", () => console.log("Ready on " + port));',
      '  process.on("SIGTERM", () => server.close(() => process.exit(0)));',
      '}',
    ].join('\n');

    const root = await createSyntheticNextProject('crashbuddy dir with spaces & $chars (1)-', script);
    let handle: NextJsServerHandle | undefined;
    try {
      handle = await startNextJsServer({
        rootDir: root,
        forceBuild: true,
        startupTimeoutMs: 5_000,
      });

      const res = await fetch(`${handle.url}/`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('ok');

      // Build-time stderr must never leak into runtime serverHandle.logs.
      expect(handle.logs.getCrashIndicators()).toEqual([]);
      expect(handle.logs.getStderr()).toEqual([]);
    } finally {
      if (handle !== undefined) {
        await handle.stop();
      }
    }
    expect(getActiveManagedProcessCount()).toBe(0);
  });

  it('fails fast on early server crash even when a grandchild keeps stdout open, and reaps the grandchild', async () => {
    const markerFile = join(tmpdir(), `crashbuddy-gpid-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    tempDirs.push(markerFile);

    const script = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });',
      'g.unref();',
      `writeFileSync(${JSON.stringify(markerFile)}, String(g.pid));`,
      'console.error("Fatal boot crash");',
      'process.exit(1);',
    ].join('\n');

    const root = await createSyntheticNextProject('crashbuddy-early-crash-', script);
    await mkdir(join(root, '.next'), { recursive: true });
    await writeFile(join(root, '.next', 'BUILD_ID'), 'build-id\n', 'utf8');

    const startedAt = performance.now();
    await expect(
      startNextJsServer({
        rootDir: root,
        startupTimeoutMs: 10_000,
      }),
    ).rejects.toThrowError(/exited early/);
    const elapsedMs = performance.now() - startedAt;

    // Must fail fast on 'exit', not hang for the 10s startupTimeoutMs waiting for 'close'.
    expect(elapsedMs).toBeLessThan(7_500);
    expect(getActiveManagedProcessCount()).toBe(0);

    const { readFile } = await import('node:fs/promises');
    const grandchildPid = Number((await readFile(markerFile, 'utf8')).trim());
    await waitForCondition(() => !isPidAlive(grandchildPid), 2_000);
    expect(isPidAlive(grandchildPid)).toBe(false);
  });

  it('retries with a fresh ephemeral port when the first auto-assigned port hits EADDRINUSE', async () => {
    const attemptFile = join(tmpdir(), `crashbuddy-retry-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    tempDirs.push(attemptFile);

    const script = [
      "const { existsSync, writeFileSync } = require('node:fs');",
      "const { createServer } = require('node:http');",
      'const portIdx = process.argv.indexOf("-p");',
      'const port = Number(process.argv[portIdx + 1]);',
      `if (!existsSync(${JSON.stringify(attemptFile)})) {`,
      `  writeFileSync(${JSON.stringify(attemptFile)}, String(port));`,
      '  console.error("Error: listen EADDRINUSE: address already in use 127.0.0.1:" + port);',
      '  process.exit(1);',
      '}',
      'const server = createServer((_req, res) => { res.writeHead(200); res.end("recovered:" + port); });',
      'server.listen(port, "127.0.0.1");',
      'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
    ].join('\n');

    const root = await createSyntheticNextProject('crashbuddy-port-retry-', script);
    await mkdir(join(root, '.next'), { recursive: true });
    await writeFile(join(root, '.next', 'BUILD_ID'), 'build-id\n', 'utf8');

    let handle: NextJsServerHandle | undefined;
    try {
      handle = await startNextJsServer({
        rootDir: root,
        startupTimeoutMs: 5_000,
      });
      const res = await fetch(`${handle.url}/`);
      expect(await res.text()).toBe(`recovered:${handle.port}`);
      // First failed attempt's EADDRINUSE stderr must not linger in the successful handle's logs.
      expect(handle.logs.getStderr()).toEqual([]);
    } finally {
      if (handle !== undefined) {
        await handle.stop();
      }
    }
    expect(getActiveManagedProcessCount()).toBe(0);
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
        expect(homeHtml).toContain('CrashBuddy Victim App');

        const feedbackResponse = await fetch(`${server.url}/api/feedback`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{bad-json',
        });
        expect(feedbackResponse.status).toBe(500);

        const rawPayload: unknown = await feedbackResponse.json();
        expect(isPlainRecord(rawPayload)).toBe(true);
        if (isPlainRecord(rawPayload)) {
          expect(typeof rawPayload['error']).toBe('string');
          expect(typeof rawPayload['stack']).toBe('string');
        }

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
        expect(getActiveManagedProcessCount()).toBe(0);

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
