import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { DEFAULT_CHECK_PLUGINS, registerDefaultChecks } from '../src/checks/index.js';
import { abruptTcpDisconnectCheck } from '../src/checks/torture/abrupt-tcp-disconnect.js';
import { parserAndRedosBombsCheck } from '../src/checks/torture/parser-and-redos-bombs.js';
import {
  extractSensitiveFlightFieldsFromFlight,
  extractSensitiveFlightFieldsFromHtml,
  rscOverfetchLeakCheck,
} from '../src/checks/torture/rsc-overfetch-leak.js';
import { singlePacketRaceCheck } from '../src/checks/torture/single-packet-race.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { getActiveManagedProcessCount } from '../src/harness/process-tree.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');

const activeServers: HttpServer[] = [];
const tempDirs: string[] = [];

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const item = results.find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`Missing check result for "${id}".`);
  }
  return item;
}

async function startMockHttpServer(
  handler: (
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ) => void | Promise<void>,
): Promise<{ readonly url: string }> {
  const server = createHttpServer((req, res) => {
    void Promise.resolve(handler(req, res));
  });
  activeServers.push(server);

  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        rejectPort(new Error('Expected TCP server address.'));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return { url: `http://127.0.0.1:${port}` };
}

function readRequestBody(req: import('node:http').IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      resolveBody(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', rejectBody);
  });
}

function makeApiDiscovery(
  routes: readonly {
    readonly path: string;
    readonly methods: readonly ('GET' | 'POST')[];
    readonly filePath?: string;
  }[],
  rootDir: string = '/tmp/torture-mock',
): DiscoveredProject {
  return {
    ...createEmptyDiscovery(rootDir),
    isNextJs: true,
    routerType: 'app',
    apiRoutes: routes.map((route) => ({
      urlPath: route.path,
      filePath: route.filePath ?? `src/app${route.path}/route.ts`,
      router: 'app',
      methods: route.methods,
    })),
  };
}

function makePageDiscovery(
  pages: readonly string[],
  rootDir: string = '/tmp/torture-mock',
): DiscoveredProject {
  return {
    ...createEmptyDiscovery(rootDir),
    isNextJs: true,
    routerType: 'app',
    pageRoutes: pages.map((urlPath) => ({
      urlPath,
      filePath: urlPath === '/' ? 'src/app/page.tsx' : `src/app${urlPath}/page.tsx`,
      router: 'app',
      isDynamic: false,
    })),
  };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined && srv.listening) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Step 8 raw-socket checks', () => {
  it('enforces loopback guard on single-packet-race and exposes chunked TOCTOU over-deduction cleanly', async () => {
    const remoteSkipped = await singlePacketRaceCheck.run({
      targetPath: '/tmp/remote-sp',
      localUrl: 'https://example.com',
      discoveredRoutes: ['/api/redeem'],
      discovery: makeApiDiscovery([{ path: '/api/redeem', methods: ['POST'] }], '/tmp/remote-sp'),
    });
    expect(remoteSkipped.passed).toBe(true);
    expect(remoteSkipped.skipped).toBe(true);

    const fixtureRoot = await mkdtemp(join(tmpdir(), 'crashtest-sp-race-'));
    tempDirs.push(fixtureRoot);
    const routeFile = join(fixtureRoot, 'src/app/api/redeem/route.ts');
    await mkdir(dirname(routeFile), { recursive: true });
    await writeFile(
      routeFile,
      'export async function POST(req: Request) { const { amount } = await req.json(); return amount; }\n',
      'utf8',
    );

    let balance = 100;
    const { url } = await startMockHttpServer(async (req, res) => {
      await readRequestBody(req);
      if (balance < 25) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Insufficient balance', walletBalance: balance }));
        return;
      }
      await new Promise((r) => setTimeout(r, 20));
      balance -= 25;
      // Intentionally send chunked encoding (no Content-Length) to verify raw HTTP/1.1 chunk decoder.
      res.writeHead(200, {
        'content-type': 'application/json',
        'transfer-encoding': 'chunked',
      });
      res.end(JSON.stringify({ ok: true, walletBalance: balance }));
    });

    const raceRes = await singlePacketRaceCheck.run({
      targetPath: fixtureRoot,
      localUrl: url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeApiDiscovery(
        [{ path: '/api/redeem', methods: ['POST'], filePath: 'src/app/api/redeem/route.ts' }],
        fixtureRoot,
      ),
    });

    expect(raceRes.passed).toBe(false);
    expect(raceRes.severity).toBe('critical');
    expect(raceRes.affectedTarget).toContain('/api/redeem');
    expect(raceRes.evidence).toContain('single-tick raw-socket 2xx mutations');
  });

  it('passes abrupt-tcp-disconnect on resilient servers and fails high when abrupt resets emit server crash logs', async () => {
    const serverLogs = new ServerLogSpy();
    let sawResetError = false;

    const { url } = await startMockHttpServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200);
        res.end('healthy');
        return;
      }

      req.on('aborted', () => {
        sawResetError = true;
      });
      req.on('error', () => {
        sawResetError = true;
      });
    });

    const passCtx: CheckContext = {
      targetPath: '/tmp/abrupt-ok',
      localUrl: url,
      serverLogs,
      discoveredRoutes: ['/', '/api/upload'],
      discovery: makeApiDiscovery([{ path: '/api/upload', methods: ['POST'] }], '/tmp/abrupt-ok'),
    };

    const passResult = await abruptTcpDisconnectCheck.run(passCtx);
    expect(passResult.passed).toBe(true);
    expect(passResult.severity).toBe('info');
    expect(sawResetError).toBe(true);

    // Simulate a server handler emitting an unhandled stream error on abrupt disconnect.
    const crashLogs = new ServerLogSpy();
    const { url: crashUrl } = await startMockHttpServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      req.on('close', () => {
        if (!req.complete) {
          crashLogs.push('stderr', 'Error [ERR_STREAM_PREMATURE_CLOSE]: Premature close\n');
        }
      });
    });

    const failResult = await abruptTcpDisconnectCheck.run({
      targetPath: '/tmp/abrupt-fail',
      localUrl: crashUrl,
      serverLogs: crashLogs,
      discoveredRoutes: ['/', '/api/upload'],
      discovery: makeApiDiscovery([{ path: '/api/upload', methods: ['POST'] }], '/tmp/abrupt-fail'),
    });

    expect(failResult.passed).toBe(false);
    expect(failResult.severity).toBe('high');
    expect(failResult.evidence).toContain('ERR_STREAM_PREMATURE_CLOSE');
  });
});

describe('Step 8 parser, ReDoS, and RSC over-fetch checks', () => {
  it('flags null-byte 500s, persistent prototype pollution, and ReDoS stalls while ignoring harmless echo endpoints', async () => {
    let protoPollutedState = false;

    const { url } = await startMockHttpServer(async (req, res) => {
      const rawUrl = req.url ?? '/';
      const pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;

      if (pathname === '/api/echo-safe') {
        const rawBody = await readRequestBody(req);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ echoed: rawBody }));
        return;
      }

      if (pathname === '/api/null-crash') {
        const rawBody = await readRequestBody(req);
        if (rawBody.includes('\\u0000') || rawBody.includes('\u0000')) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end('{"error":"invalid byte sequence for encoding UTF8: 0x00"}');
          return;
        }
        res.writeHead(200);
        res.end('{"ok":true}');
        return;
      }

      if (pathname === '/api/proto-target') {
        const rawBody = await readRequestBody(req);
        if (rawBody.includes('"__proto__"')) {
          protoPollutedState = true;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            protoPollutedState ? { ok: true, crashtestPolluted: true } : { ok: true },
          ),
        );
        return;
      }

      if (pathname === '/api/redos-search') {
        if (rawUrl.includes('a.') && rawUrl.includes('!')) {
          await new Promise((r) => setTimeout(r, 1_650));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"results":[]}');
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    const safeOnly = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-safe',
      localUrl: url,
      discoveredRoutes: ['/api/echo-safe'],
      discovery: makeApiDiscovery(
        [{ path: '/api/echo-safe', methods: ['POST'] }],
        '/tmp/parser-safe',
      ),
    });
    expect(safeOnly.passed).toBe(true);
    expect(safeOnly.severity).toBe('info');

    const failRes = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-fail',
      localUrl: url,
      discoveredRoutes: ['/api/null-crash', '/api/proto-target', '/api/redos-search'],
      discovery: makeApiDiscovery(
        [
          { path: '/api/null-crash', methods: ['POST'] },
          { path: '/api/proto-target', methods: ['POST'] },
          { path: '/api/redos-search', methods: ['GET'] },
        ],
        '/tmp/parser-fail',
      ),
    });

    expect(failRes.passed).toBe(false);
    expect(failRes.severity).toBe('high');
    expect(failRes.affectedTarget).toContain('/api/null-crash');
    expect(failRes.affectedTarget).toContain('/api/proto-target');
    expect(failRes.affectedTarget).toContain('/api/redos-search');
    expect(failRes.evidence).toContain('crashtestPolluted');
  }, 15_000);

  it('extracts sensitive keys from HTML and RSC Flight streams without ever exposing raw values', async () => {
    const htmlWithLeak = [
      '<html><body><p>Hello</p>',
      '<script>self.__next_f.push([1,"1a:[\\"$\\",\\"$L1\\",null,{\\"user\\":{\\"name\\":\\"Alice\\",\\"passwordHash\\":\\"$2b$12$SECRET_VALUE_MUST_NOT_APPEAR\\"}}]\\n"])</script>',
      '</body></html>',
    ].join('');
    expect(extractSensitiveFlightFieldsFromHtml(htmlWithLeak)).toEqual(['passwordHash']);

    const cleanFlight = [
      '0:["$","$L1",null,{"user":{"name":"Alice","passwordHash":null,"refreshToken":"","stripeCustomerId":"$undefined","salt":"$1f","note":"Do not expose passwordHash"}}]',
    ].join('\n');
    expect(extractSensitiveFlightFieldsFromFlight(cleanFlight)).toEqual([]);

    const { url } = await startMockHttpServer((req, res) => {
      if (req.url === '/safe') {
        if (req.headers['rsc'] === '1') {
          res.writeHead(200, { 'content-type': 'text/x-component' });
          res.end('0:["$","div",null,{"children":"Safe public page"}]\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>Safe public page</body></html>');
        return;
      }

      if (req.url === '/leaky') {
        if (req.headers['rsc'] === '1') {
          res.writeHead(200, { 'content-type': 'text/x-component' });
          res.end(
            '2:["$","$L3",null,{"profile":{"name":"Bob","stripeCustomerId":"cus_SUPER_RAW_SECRET_999","refresh_token":"rt_RAW_SECRET_VALUE_777"}}]\n',
          );
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          '<html><body>Profile<script>self.__next_f.push([1,"2:[\\"$\\",\\"$L3\\",null,{\\"profile\\":{\\"name\\":\\"Bob\\",\\"passwordHash\\":\\"$2b$12$RAW_BCRYPT_DO_NOT_LEAK\\"}}]\\n"])</script></body></html>',
        );
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    const safeOnlyRes = await rscOverfetchLeakCheck.run({
      targetPath: '/tmp/rsc-safe',
      localUrl: url,
      discoveredRoutes: ['/safe'],
      discovery: makePageDiscovery(['/safe'], '/tmp/rsc-safe'),
    });
    expect(safeOnlyRes.passed).toBe(true);
    expect(safeOnlyRes.severity).toBe('info');

    const leakRes = await rscOverfetchLeakCheck.run({
      targetPath: '/tmp/rsc-leak',
      localUrl: url,
      discoveredRoutes: ['/safe', '/leaky'],
      discovery: makePageDiscovery(['/safe', '/leaky'], '/tmp/rsc-leak'),
    });
    expect(leakRes.passed).toBe(false);
    expect(leakRes.severity).toBe('high');
    expect(leakRes.affectedTarget).toBe('/leaky');
    expect(leakRes.evidence).toContain('passwordHash');
    expect(leakRes.evidence).toContain('stripeCustomerId');
    expect(leakRes.evidence).toContain('refresh_token');

    const serialized = JSON.stringify(leakRes);
    expect(serialized).not.toContain('cus_SUPER_RAW_SECRET_999');
    expect(serialized).not.toContain('rt_RAW_SECRET_VALUE_777');
    expect(serialized).not.toContain('RAW_BCRYPT_DO_NOT_LEAK');
  });
});

describe('Step 8 torture checks integration against test-fixtures/victim-app', () => {
  it(
    'catches Bugs 16, 17, 18 and single-packet race on /api/redeem with zero leaked processes',
    async () => {
      const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
      expect(discovery.isNextJs).toBe(true);

      let server: NextJsServerHandle | undefined;
      let browserSession: BrowserSession | undefined;

      try {
        server = await startNextJsServer({
          rootDir: VICTIM_APP_DIR,
          startupTimeoutMs: 30_000,
        });
        browserSession = createBrowserSession();

        const resetBefore = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetBefore.status).toBe(200);

        const discoveredRoutes = Array.from(
          new Set([
            ...discovery.pageRoutes.map((route) => route.urlPath),
            ...discovery.apiRoutes.map((route) => route.urlPath),
          ]),
        );

        const ctx: CheckContext = {
          targetPath: VICTIM_APP_DIR,
          localUrl: server.url,
          serverLogs: server.logs,
          ...(server.cage !== undefined
            ? {
                cage: server.cage,
                cageMemoryLimitMb: server.cage.memoryLimitMb,
              }
            : {}),
          ignoredRoutes: ['/api/reset'],
          browserSession,
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        expect(results).toHaveLength(DEFAULT_CHECK_PLUGINS.length);

        // Raw-Socket Single-Packet Race on /api/redeem
        const spRace = findResult(results, 'concurrency/single-packet-race');
        expect(spRace.passed).toBe(false);
        expect(spRace.severity).toBe('critical');
        expect(spRace.evidence).toContain('/api/redeem');

        // Bug 5 still detected alongside single-packet race thanks to per-user balance isolation
        const dsRace = findResult(results, 'concurrency/double-spend-race');
        expect(dsRace.passed).toBe(false);
        expect(dsRace.severity).toBe('critical');

        // Bug 16: RSC over-fetch leak on /account-preview (field names only, never raw values)
        const rscLeak = findResult(results, 'auth/rsc-overfetch-leak');
        expect(rscLeak.passed).toBe(false);
        expect(rscLeak.severity).toBe('high');
        expect(rscLeak.evidence).toContain('/account-preview');
        expect(rscLeak.evidence).toContain('passwordHash');
        expect(rscLeak.evidence).toContain('stripeCustomerId');

        // Bug 17: Null-byte / deep JSON crash on POST /api/search-notes
        const parserBombs = findResult(results, 'chaos/parser-and-redos-bombs');
        expect(parserBombs.passed).toBe(false);
        expect(parserBombs.severity).toBe('high');
        expect(parserBombs.evidence).toContain('/api/search-notes');

        // Bug 18: localStorage QuotaExceededError crash on /preferences
        const browserTorture = findResult(results, 'browser/client-state-torture');
        expect(browserTorture.passed).toBe(false);
        expect(browserTorture.severity).toBe('high');
        expect(browserTorture.evidence).toContain('/preferences');
        expect(browserTorture.evidence).toContain('QuotaExceededError');

        const serializedAll = JSON.stringify(results);
        expect(serializedAll).not.toContain('fakeVictimBcryptHash');
        expect(serializedAll).not.toContain('cus_FAKE_VICTIM_CUSTOMER_888');
        expect(serializedAll).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

        const resetAfter = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetAfter.status).toBe(200);
      } finally {
        if (browserSession !== undefined) {
          await browserSession.close();
        }
        if (server !== undefined) {
          await server.stop();
        }
      }

      expect(getActiveManagedProcessCount()).toBe(0);
    },
    180_000,
  );
});
