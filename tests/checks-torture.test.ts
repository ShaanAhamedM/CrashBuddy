import { createServer as createTcpServer, Socket, type Server as TcpServer } from 'node:net';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { createClientStateTortureCheck } from '../src/checks/browser/client-state-torture.js';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { DEFAULT_CHECK_PLUGINS, registerDefaultChecks } from '../src/checks/index.js';
import {
  createDoubleSpendRaceCheck,
  DOUBLE_SPEND_PROBE_CODE,
} from '../src/checks/load/double-spend-race.js';
import { abruptTcpDisconnectCheck } from '../src/checks/torture/abrupt-tcp-disconnect.js';
import {
  buildDeepProtoJsonBomb,
  evaluateRedosStall,
  parserAndRedosBombsCheck,
} from '../src/checks/torture/parser-and-redos-bombs.js';
import {
  buildHttp1PostRequestBuffer,
  connectRawSocket,
  decodeChunkedBody,
  destroySocketAbruptly,
  formatHttpHostHeader,
  readRawHttpResponse,
  writeBufferAndDrain,
} from '../src/checks/torture/raw-tcp-http.js';
import {
  extractSensitiveFlightFieldsFromFlight,
  extractSensitiveFlightFieldsFromHtml,
  rscOverfetchLeakCheck,
} from '../src/checks/torture/rsc-overfetch-leak.js';
import {
  createSinglePacketRaceCheck,
  SINGLE_PACKET_PROBE_CODE,
  singlePacketRaceCheck,
} from '../src/checks/torture/single-packet-race.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { getActiveManagedProcessCount } from '../src/harness/process-tree.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');

const activeTcpServers: TcpServer[] = [];
const tempDirs: string[] = [];

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const item = results.find((entry) => entry.id === id);
  if (item === undefined) {
    throw new Error(`Missing check result for "${id}".`);
  }
  return item;
}

async function startRawTcpServer(
  onSocket: (socket: Socket) => void,
): Promise<{ readonly port: number; readonly url: string }> {
  const openSockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    openSockets.add(socket);
    socket.on('close', () => {
      openSockets.delete(socket);
    });
    socket.on('error', () => {
      openSockets.delete(socket);
    });
    onSocket(socket);
  });
  const origClose = server.close.bind(server);
  server.close = ((cb?: (err?: Error) => void) => {
    for (const sock of openSockets) {
      if (!sock.destroyed) {
        sock.destroy();
      }
    }
    return origClose(cb);
  }) as typeof server.close;
  activeTcpServers.push(server);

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

  return { port, url: `http://127.0.0.1:${port}` };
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
  await cleanupMockServers();

  while (activeTcpServers.length > 0) {
    const srv = activeTcpServers.pop();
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

    const fixtureRoot = await mkdtemp(join(tmpdir(), 'crashbuddy-sp-race-'));
    tempDirs.push(fixtureRoot);
    const routeFile = join(fixtureRoot, 'src/app/api/redeem/route.ts');
    await mkdir(dirname(routeFile), { recursive: true });
    await writeFile(
      routeFile,
      'export async function POST(req: Request) { const { amount } = await req.json(); return amount; }\n',
      'utf8',
    );

    let balance = 100;
    const { url } = await startMockServer(async (req, res) => {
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

  it('reports single-packet-race as not exercised (skipped) when every request is rejected before the handler', async () => {
    const lockedServer = await startMockServer(async (req, res) => {
      await readRequestBody(req);
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'login required' }));
    });

    const result = await singlePacketRaceCheck.run({
      targetPath: '/tmp/locked-sp',
      localUrl: lockedServer.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeApiDiscovery([{ path: '/api/redeem', methods: ['POST'] }], '/tmp/locked-sp'),
    });

    expect(result.passed).toBe(true);
    expect(result.skipped).toBe(true);
    expect(result.summary).toContain('could be exercised');
    expect(result.evidence).toContain('POST /api/redeem (HTTP 401)');
  });

  it('uses distinct coupon codes in single-packet-race and double-spend-race so back-to-back single-use coupon checks never contaminate each other', async () => {
    expect(SINGLE_PACKET_PROBE_CODE).not.toBe(DOUBLE_SPEND_PROBE_CODE);

    const fixtureRoot = await mkdtemp(join(tmpdir(), 'crashbuddy-coupon-isolation-'));
    tempDirs.push(fixtureRoot);
    const routeFile = join(fixtureRoot, 'src/app/api/coupon/route.ts');
    await mkdir(dirname(routeFile), { recursive: true });
    await writeFile(
      routeFile,
      'export async function POST(req: Request) { const { coupon, couponCode, code, voucher, promoCode } = await req.json(); return Response.json({ coupon, couponCode, code, voucher, promoCode }); }\n',
      'utf8',
    );

    const usedCoupons = new Set<string>();
    const spSentCodes = new Set<string>();
    const dsSentCodes = new Set<string>();
    let phase: 'sp' | 'ds' = 'sp';

    const { url } = await startMockServer(async (req, res) => {
      const rawBody = await readRequestBody(req);
      const parsed: unknown = JSON.parse(rawBody);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        res.writeHead(400);
        res.end('invalid payload');
        return;
      }

      const record = parsed as Record<string, unknown>;
      const targetSet = phase === 'sp' ? spSentCodes : dsSentCodes;
      for (const field of ['coupon', 'couponCode', 'code', 'voucher', 'promoCode']) {
        const value = record[field];
        if (typeof value === 'string' && value.length > 0) {
          targetSet.add(value);
        }
      }

      const couponValue = typeof record['couponCode'] === 'string' ? record['couponCode'] : '';
      if (couponValue === '' || usedCoupons.has(couponValue)) {
        res.writeHead(409, { 'content-type': 'text/plain' });
        res.end('Coupon already used');
        return;
      }

      // 25ms TOCTOU race window before marking the single-use coupon redeemed.
      await new Promise((r) => setTimeout(r, 25));
      usedCoupons.add(couponValue);
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('redeemed');
    });

    const ctx: CheckContext = {
      targetPath: fixtureRoot,
      localUrl: url,
      discoveredRoutes: ['/api/coupon'],
      discovery: makeApiDiscovery(
        [{ path: '/api/coupon', methods: ['POST'], filePath: 'src/app/api/coupon/route.ts' }],
        fixtureRoot,
      ),
    };

    phase = 'sp';
    const spResult = await createSinglePacketRaceCheck({ concurrency: 5 }).run(ctx);
    expect(spResult.passed).toBe(false);
    expect(spResult.severity).toBe('critical');
    expect(spResult.evidence).toContain('/api/coupon');

    // Run double-spend-race immediately against the SAME stateful server without resetting usedCoupons.
    phase = 'ds';
    const dsResult = await createDoubleSpendRaceCheck({ concurrency: 5 }).run(ctx);
    expect(dsResult.passed).toBe(false);
    expect(dsResult.severity).toBe('critical');
    expect(dsResult.evidence).toContain('/api/coupon');

    expect(spSentCodes.size).toBeGreaterThan(0);
    expect(dsSentCodes.size).toBeGreaterThan(0);
    for (const code of spSentCodes) {
      expect(dsSentCodes.has(code)).toBe(false);
    }
    expect(spSentCodes).toEqual(new Set([SINGLE_PACKET_PROBE_CODE]));
    expect(dsSentCodes).toEqual(new Set([DOUBLE_SPEND_PROBE_CODE]));
  });

  it('passes abrupt-tcp-disconnect on resilient servers and fails high when abrupt resets emit server crash logs', async () => {
    const serverLogs = new ServerLogSpy();
    let sawResetError = false;

    const { url } = await startMockServer((req, res) => {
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
    const { url: crashUrl } = await startMockServer((req, res) => {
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

    const { url } = await startMockServer(async (req, res) => {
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
            protoPollutedState ? { ok: true, crashbuddyPolluted: true } : { ok: true },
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
    expect(failRes.evidence).toContain('crashbuddyPolluted');
  }, 15_000);

  it('does not blame the bombs for a route that already fails on a clean request, and says so', async () => {
    const { url } = await startMockServer(async (req, res) => {
      await readRequestBody(req);
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/always-broken') {
        // Fails on every input, clean or not.
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"error":"database is down"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const onlyBroken = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-broken-baseline',
      localUrl: url,
      discoveredRoutes: ['/api/always-broken'],
      discovery: makeApiDiscovery([{ path: '/api/always-broken', methods: ['POST'] }], '/tmp/parser-broken-baseline'),
    });
    expect(onlyBroken.passed).toBe(true);
    expect(onlyBroken.skipped).toBe(true);
    expect(onlyBroken.summary).toContain('already answers HTTP 5xx to a clean request');
    expect(onlyBroken.evidence).toContain('POST /api/always-broken (HTTP 500 on a clean request)');

    const mixed = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-mixed-baseline',
      localUrl: url,
      discoveredRoutes: ['/api/always-broken', '/api/fine'],
      discovery: makeApiDiscovery(
        [
          { path: '/api/always-broken', methods: ['POST'] },
          { path: '/api/fine', methods: ['POST'] },
        ],
        '/tmp/parser-mixed-baseline',
      ),
    });
    expect(mixed.passed).toBe(true);
    expect(mixed.skipped).not.toBe(true);
    expect(mixed.summary).toContain('All 1 mutable');
    expect(mixed.evidence).toContain('Not judged');
    expect(mixed.evidence).toContain('POST /api/always-broken');
  });

  it(
    'reports a server that stops answering after the ReDoS bombs and stops probing further routes',
    async () => {
      let frozen = false;
      const probedPaths: string[] = [];
      const { url } = await startMockServer(async (req, res) => {
        const raw = await readRequestBody(req);
        probedPaths.push(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
        if (frozen || raw.includes('a.a.a.a.a.a.a.a.')) {
          // A catastrophic regex has blocked the event loop: never answer again.
          frozen = true;
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });

      const result = await parserAndRedosBombsCheck.run({
        targetPath: '/tmp/parser-frozen',
        localUrl: url,
        discoveredRoutes: ['/api/first', '/api/second'],
        discovery: makeApiDiscovery(
          [
            { path: '/api/first', methods: ['POST'] },
            { path: '/api/second', methods: ['POST'] },
          ],
          '/tmp/parser-frozen',
        ),
      });

      expect(result.passed).toBe(false);
      expect(result.evidence).toContain('left the server unresponsive after the ReDoS bombs');
      expect(result.evidence).toContain('the remaining routes were not probed');
      expect(probedPaths).not.toContain('/api/second');
    },
    90_000,
  );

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

    const { url } = await startMockServer((req, res) => {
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

describe('Step 8 review regression tests', () => {
  it('formats IPv6 Host headers, parses RFC 9112 chunked/Content-Length/100/204 responses, and destroys sockets safely', async () => {
    expect(formatHttpHostHeader(new URL('http://[::1]:3000/api/redeem?x=1'))).toBe('[::1]:3000');
    expect(formatHttpHostHeader(new URL('http://[::1]/api/redeem'))).toBe('[::1]');
    expect(formatHttpHostHeader(new URL('http://127.0.0.1:4000/api'))).toBe('127.0.0.1:4000');

    const reqText = buildHttp1PostRequestBuffer(
      new URL('http://[::1]:3000/api/redeem?coupon=1'),
      '{"ok":true}',
      { 'Content-Type': 'application/problem+json', 'X-Trace': 'abc' },
    ).toString('utf8');
    expect(reqText).toContain('POST /api/redeem?coupon=1 HTTP/1.1\r\n');
    expect(reqText).toContain('Host: [::1]:3000\r\n');
    expect(reqText).toContain('Content-Type: application/problem+json\r\n');
    expect(reqText.match(/content-type:/gi)).toHaveLength(1);
    expect(() =>
      buildHttp1PostRequestBuffer(new URL('http://127.0.0.1:3000/api'), '{}', { Host: 'evil.com' }),
    ).toThrow(/Cannot override managed HTTP header/);

    // Chunk body intentionally contains literal `\r\n0\r\n\r\n` plus chunk extension and trailer headers.
    const trickyChunk = 'hello\r\n0\r\n\r\nworld';
    const rawChunked = Buffer.from(
      `${trickyChunk.length.toString(16)};ext=1\r\n${trickyChunk}\r\n4\r\nDONE\r\n0;last=yes\r\nX-Trailer: ok\r\n\r\n`,
      'ascii',
    );
    const decoded = decodeChunkedBody(rawChunked, 1024);
    expect(decoded.complete).toBe(true);
    expect(decoded.truncated).toBe(false);
    expect(decoded.malformed).toBe(false);
    expect(decoded.body.toString('utf8')).toBe('hello\r\n0\r\n\r\nworldDONE');

    // destroySocketAbruptly must not throw ERR_INVALID_HANDLE_TYPE on TLSSocket or emit unhandled error on unconnected Socket.
    const plainUnconnected = new Socket();
    expect(() => destroySocketAbruptly(plainUnconnected)).not.toThrow();
    expect(plainUnconnected.destroyed).toBe(true);

    const tlsSocket = new TLSSocket(new Socket());
    expect(() => destroySocketAbruptly(tlsSocket)).not.toThrow();
    expect(tlsSocket.destroyed).toBe(true);
    await new Promise((resolveTick) => setImmediate(resolveTick));

    // Verify 100 Continue + Content-Length truncation + 204 No Content + chunked trailers over raw TCP.
    let requestCounter = 0;
    const { url } = await startRawTcpServer((socket) => {
      const idx = requestCounter;
      requestCounter += 1;
      socket.once('data', () => {
        if (idx === 0) {
          socket.write(
            'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n0123456789abcdefghij',
          );
          return;
        }
        if (idx === 1) {
          socket.write('HTTP/1.1 204 No Content\r\n\r\n');
          return;
        }
        socket.write(
          Buffer.concat([
            Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n', 'ascii'),
            rawChunked,
          ]),
        );
      });
    });

    // 1. Interim 100 Continue + Content-Length > maxBodyBytes marks bodyTruncated=true accurately.
    const sock1 = await connectRawSocket(new URL(url), { timeoutMs: 2_000 });
    await writeBufferAndDrain(sock1, Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    const res1 = await readRawHttpResponse(sock1, url, { timeoutMs: 2_000, maxBodyBytes: 10 });
    expect(res1.status).toBe(200);
    expect(res1.bodyText).toBe('0123456789');
    expect(res1.bodyTruncated).toBe(true);

    // 2. 204 No Content completes immediately even though peer stays open.
    const sock2 = await connectRawSocket(new URL(url), { timeoutMs: 2_000 });
    await writeBufferAndDrain(sock2, Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    const res2 = await readRawHttpResponse(sock2, url, { timeoutMs: 2_000 });
    expect(res2.status).toBe(204);
    expect(res2.bodyText).toBe('');

    // 3. Chunked response with embedded `\r\n0\r\n\r\n` + extensions + trailers completes immediately.
    const sock3 = await connectRawSocket(new URL(url), { timeoutMs: 2_000 });
    await writeBufferAndDrain(sock3, Buffer.from('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'));
    const res3 = await readRawHttpResponse(sock3, url, { timeoutMs: 2_000 });
    expect(res3.status).toBe(200);
    expect(res3.bodyText).toBe('hello\r\n0\r\n\r\nworldDONE');

    // 4. Already-destroyed socket rejects immediately instead of waiting for timeout.
    await expect(readRawHttpResponse(plainUnconnected, url, { timeoutMs: 2_000 })).rejects.toThrow(
      /already closed/i,
    );

    // 5. writeBufferAndDrain respects AbortSignal.
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error('write-cancelled'));
    await expect(
      writeBufferAndDrain(plainUnconnected, Buffer.from('abc'), { signal: abortCtrl.signal }),
    ).rejects.toThrow(/write-cancelled/);
  });

  it('aborts sibling staged sockets on pre-barrier failure and propagates ctx.signal in single-packet-race', async () => {
    let connectedCount = 0;
    let openServerSockets = 0;
    let receivedFullBodyCount = 0;

    const { url } = await startRawTcpServer((socket) => {
      connectedCount += 1;
      openServerSockets += 1;
      const myIndex = connectedCount;
      socket.on('close', () => {
        openServerSockets -= 1;
      });
      socket.on('data', (chunk) => {
        if (chunk.toString('utf8').endsWith('}')) {
          receivedFullBodyCount += 1;
        }
        // Force the 3rd socket to fail with RST while writing prefix before the barrier.
        if (myIndex === 3) {
          socket.resetAndDestroy();
        }
      });
    });

    const raceCheck = createSinglePacketRaceCheck({ concurrency: 4 });
    const preBarrierRes = await raceCheck.run({
      targetPath: '/tmp/sp-pre-barrier',
      localUrl: url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeApiDiscovery([{ path: '/api/redeem', methods: ['POST'] }], '/tmp/sp-pre-barrier'),
    });

    // Give TCP closes a moment to propagate on loopback.
    await new Promise((r) => setTimeout(r, 80));
    expect(preBarrierRes.passed).toBe(false);
    expect(receivedFullBodyCount).toBe(0);
    expect(openServerSockets).toBe(0);

    // Verify caller AbortSignal propagates as rejection rather than being swallowed into probeErrors.
    const callerAbort = new AbortController();
    callerAbort.abort(new Error('audit-cancelled-by-caller'));
    await expect(
      raceCheck.run({
        targetPath: '/tmp/sp-abort',
        localUrl: url,
        signal: callerAbort.signal,
        discoveredRoutes: ['/api/redeem'],
        discovery: makeApiDiscovery([{ path: '/api/redeem', methods: ['POST'] }], '/tmp/sp-abort'),
      }),
    ).rejects.toThrow(/audit-cancelled-by-caller/);
  });

  it('catches abrupt-tcp-disconnect crash logs even after ServerLogSpy ring buffer wraps and fails when 0 sockets connect', async () => {
    // Fill a small ring buffer past capacity before the check runs so getLines().length stays saturated.
    const wrappedLogs = new ServerLogSpy(10);
    for (let i = 0; i < 15; i += 1) {
      wrappedLogs.push('stdout', `benign startup line ${i}\n`);
    }
    expect(wrappedLogs.getLines()).toHaveLength(10);

    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      req.on('close', () => {
        if (!req.complete) {
          wrappedLogs.push('stderr', '\u001b[31mError [ERR_STREAM_PREMATURE_CLOSE]: Premature close\u001b[0m\n');
        }
      });
    });

    const wrappedResult = await abruptTcpDisconnectCheck.run({
      targetPath: '/tmp/abrupt-wrapped',
      localUrl: url,
      serverLogs: wrappedLogs,
      discoveredRoutes: ['/', '/api/upload'],
      discovery: makeApiDiscovery([{ path: '/api/upload', methods: ['POST'] }], '/tmp/abrupt-wrapped'),
    });
    expect(wrappedResult.passed).toBe(false);
    expect(wrappedResult.severity).toBe('high');
    expect(wrappedResult.evidence).toContain('ERR_STREAM_PREMATURE_CLOSE');

    // Verify 0 connected sockets against an unused local port does NOT falsely pass.
    const closedServer = createTcpServer();
    const unusedPort = await new Promise<number>((resolvePort, rejectPort) => {
      closedServer.once('error', rejectPort);
      closedServer.listen(0, '127.0.0.1', () => {
        const addr = closedServer.address();
        if (addr === null || typeof addr !== 'object') {
          rejectPort(new Error('Expected TCP address.'));
          return;
        }
        const port = addr.port;
        closedServer.close(() => resolvePort(port));
      });
    });

    const refusedResult = await abruptTcpDisconnectCheck.run({
      targetPath: '/tmp/abrupt-refused',
      localUrl: `http://127.0.0.1:${unusedPort}`,
      discoveredRoutes: ['/', '/api/upload'],
      discovery: makeApiDiscovery([{ path: '/api/upload', methods: ['POST'] }], '/tmp/abrupt-refused'),
    });
    expect(refusedResult.passed).toBe(false);
    expect(refusedResult.severity).toBe('high');
  });

  it('avoids RSC Flight false positives on booleans, normal JS, text chunks, and HTML responses while catching JS-escaped leaks', async () => {
    // Booleans (true/false), numeric 0, empty/null containers, and Flight sentinels must NOT false-positive.
    const cleanModelRow =
      '0:["$","$L1",null,{"schema":{"passwordHash":true,"ssn":false,"salt":0,"internalNotes":[null,"",false],"privateKey":{"required":true,"masked":false},"taxId":"$D2026-01-01T00:00:00.000Z"}}]\n';
    expect(extractSensitiveFlightFieldsFromFlight(cleanModelRow)).toEqual([]);

    // Plain JS code, Flight `T` text chunks, and `I` import metadata must NOT false-positive.
    const nonModelContent = [
      'const docs = {"passwordHash": "example_doc_value", "secretKey": "demo"};',
      '1:I[123,["chunk.js"],"passwordHash"]',
      '3:T45,Example JSON payload: {"passwordHash":"example","stripeCustomerId":"cus_demo"}',
    ].join('\n');
    expect(extractSensitiveFlightFieldsFromFlight(nonModelContent)).toEqual([]);

    // HTML prose outside <script> must NOT false-positive.
    const htmlProse =
      '<html><body><pre>self.__next_f.push([1,"0:{\\"passwordHash\\":\\"example\\"}"])</pre></body></html>';
    expect(extractSensitiveFlightFieldsFromHtml(htmlProse)).toEqual([]);

    // Single-quoted JS push with `$Live...` secret value MUST be caught without leaking value,
    // and split multi-push Flight rows must be stitched accurately.
    const jsEscapedHtml = [
      "<html><body><script>self.__next_f.push([1,'1a:{\"user\":{\"secretKey\":\"$LiveSecret_NEVER_LEAK\"}}'])</script>",
      '<script>self.__next_f.push([1,"1b:{\\"profile\\":{\\"refresh"])</script>',
      '<script>self.__next_f.push([1,"Token\\":\\"rt_SPLIT_SECRET_999\\"}}\\n"])</script></body></html>',
    ].join('');
    expect(extractSensitiveFlightFieldsFromHtml(jsEscapedHtml)).toEqual([
      'refreshToken',
      'secretKey',
    ]);

    // A Pages Router / HTML endpoint that ignores `RSC: 1` and returns `text/html` containing inline JS
    // must NOT false-positive.
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><body><script>window.__DOCS__ = {"passwordHash": "not-rsc-flight", "secretKey": "demo"};</script></body></html>',
      );
    });

    const pagesHtmlRes = await rscOverfetchLeakCheck.run({
      targetPath: '/tmp/rsc-pages-html',
      localUrl: url,
      discoveredRoutes: ['/docs'],
      discovery: makePageDiscovery(['/docs'], '/tmp/rsc-pages-html'),
    });
    expect(pagesHtmlRes.passed).toBe(true);
  });

  it('calibrates ReDoS latency against cold-starts/baselines, avoids echo proto false positives, and strips raw NUL bytes from fixHint', async () => {
    // 1. Deep proto bomb validation and zero host Object.prototype mutation.
    expect(() => buildDeepProtoJsonBomb(0)).toThrow(RangeError);
    expect(() => buildDeepProtoJsonBomb(20_000)).toThrow(RangeError);
    const bomb = buildDeepProtoJsonBomb(250);
    expect(bomb).toContain('"__proto__"');
    expect('crashbuddyPolluted' in ({} as Record<string, unknown>)).toBe(false);

    // 2. evaluateRedosStall rejects unrelated Cage lag spikes on fast responses & slow baseline endpoints,
    //    while still catching true synchronous ReDoS freezes.
    expect(
      evaluateRedosStall({
        responseDurationMs: 12,
        baselineDurationMs: 10,
        cageSamplesDuringProbe: [
          { type: 'metrics', ts: 100, heapUsedBytes: 1, rssBytes: 1, elp99Ms: 320, elMaxMs: 350 },
        ],
      }).stalled,
    ).toBe(false);

    expect(
      evaluateRedosStall({
        responseDurationMs: 1_750,
        baselineDurationMs: 1_600,
        cageSamplesDuringProbe: [],
      }).stalled,
    ).toBe(false);

    expect(
      evaluateRedosStall({
        responseDurationMs: 420,
        baselineDurationMs: 10,
        cageSamplesDuringProbe: [
          { type: 'metrics', ts: 100, heapUsedBytes: 1, rssBytes: 1, elp99Ms: 280, elMaxMs: 390 },
        ],
      }).stalled,
    ).toBe(true);

    // 3. Cold-start route (first GET slow at 600ms, warm requests fast at 5ms) + history-storing POST
    //    must NOT false-positive.
    let coldGetHits = 0;
    const savedHistory: string[] = [];
    const { url } = await startMockServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/history') {
        const raw = await readRequestBody(req);
        savedHistory.push(raw);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, recentRawStrings: savedHistory }));
        return;
      }
      if (pathname === '/api/search-cold') {
        coldGetHits += 1;
        if (coldGetHits === 1) {
          await new Promise((r) => setTimeout(r, 600));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"results":[]}');
        return;
      }
      if (pathname === '/api/null-500') {
        const raw = await readRequestBody(req);
        if (raw.includes('\\u0000') || raw.includes('\u0000')) {
          res.writeHead(500);
          res.end('fail');
          return;
        }
        res.writeHead(200);
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const cleanRes = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-cold-history',
      localUrl: url,
      discoveredRoutes: ['/api/history', '/api/search-cold'],
      discovery: makeApiDiscovery(
        [
          { path: '/api/history', methods: ['POST'] },
          { path: '/api/search-cold', methods: ['GET'] },
        ],
        '/tmp/parser-cold-history',
      ),
    });
    expect(cleanRes.passed).toBe(true);

    // 4. Verify fixHint never contains a raw 0x00 NUL byte.
    const nullFailRes = await parserAndRedosBombsCheck.run({
      targetPath: '/tmp/parser-null-hint',
      localUrl: url,
      discoveredRoutes: ['/api/null-500'],
      discovery: makeApiDiscovery([{ path: '/api/null-500', methods: ['POST'] }], '/tmp/parser-null-hint'),
    });
    expect(nullFailRes.passed).toBe(false);
    expect(nullFailRes.fixHint).toContain('\\u0000');
    expect(nullFailRes.fixHint?.includes('\u0000')).toBe(false);
  }, 15_000);

  it(
    'catches sessionStorage QuotaExceededError, avoids Slow-3G false positives on large valid bundles, and aborts cleanly',
    async () => {
      const largeValidBundle = `/* ${'x'.repeat(180 * 1024)} */\ndocument.getElementById('app').textContent = 'Hydrated Large Bundle';\n`;

      const { url } = await startMockServer((req, res) => {
        if (req.url === '/session-crash') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body><h1>Session Test</h1><script>window.sessionStorage.setItem("k", "v");</script></body></html>',
          );
          return;
        }
        if (req.url === '/large-bundle') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body><div id="app"></div><script async src="/big.js"></script></body></html>',
          );
          return;
        }
        if (req.url === '/big.js') {
          res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
          res.end(largeValidBundle);
          return;
        }
        if (req.url === '/true-blank') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html><body><div id="empty"></div></body></html>');
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });

      const browserSession = createBrowserSession();
      try {
        // 1. Uncaught sessionStorage.setItem QuotaExceededError is caught.
        const fastCheck = createClientStateTortureCheck({
          slow3gLatencyMs: 50,
          slow3gThroughputBps: 50 * 1024,
          cpuThrottleRate: 2,
          elevatorNavTimeoutMs: 10_000,
          elevatorRenderWaitMs: 6_000,
        });

        const sessionRes = await fastCheck.run({
          targetPath: '/tmp/browser-session-quota',
          localUrl: url,
          browserSession,
          discoveredRoutes: ['/session-crash'],
          discovery: makePageDiscovery(['/session-crash'], '/tmp/browser-session-quota'),
        });
        expect(sessionRes.passed).toBe(false);
        expect(sessionRes.evidence).toContain('QuotaExceededError');
        expect(sessionRes.evidence).toContain('sessionStorage');

        // 2. Large valid async bundle (180 KB @ 50 KB/s = ~3.6s) passes without false-positive blank screen!
        const largeBundleRes = await fastCheck.run({
          targetPath: '/tmp/browser-large-bundle',
          localUrl: url,
          browserSession,
          discoveredRoutes: ['/large-bundle'],
          discovery: makePageDiscovery(['/large-bundle'], '/tmp/browser-large-bundle'),
        });
        expect(largeBundleRes.passed).toBe(true);

        // 3. Genuine blank page after assets settle still fails!
        const blankRes = await fastCheck.run({
          targetPath: '/tmp/browser-true-blank',
          localUrl: url,
          browserSession,
          discoveredRoutes: ['/true-blank'],
          discovery: makePageDiscovery(['/true-blank'], '/tmp/browser-true-blank'),
        });
        expect(blankRes.passed).toBe(false);
        expect(blankRes.evidence).toContain('blank white screen');

        // 4. Aborting ctx.signal propagates cleanly without hanging or leaking contexts.
        const abortCtrl = new AbortController();
        const abortTimer = setTimeout(() => {
          abortCtrl.abort(new Error('browser-torture-cancelled'));
        }, 120);
        abortTimer.unref();
        try {
          await expect(
            fastCheck.run({
              targetPath: '/tmp/browser-abort',
              localUrl: url,
              browserSession,
              signal: abortCtrl.signal,
              discoveredRoutes: ['/large-bundle'],
              discovery: makePageDiscovery(['/large-bundle'], '/tmp/browser-abort'),
            }),
          ).rejects.toThrow(/aborted|cancelled|closed/i);
        } finally {
          clearTimeout(abortTimer);
        }
      } finally {
        await browserSession.close();
      }
    },
    60_000,
  );

  it(
    'does not blame storage, timezone or slow-3G scenarios for an error that already happens on the normal page',
    async () => {
      const { url } = await startMockServer((req, res) => {
        if (req.url === '/already-broken') {
          // Throws on every load, with or without any torture scenario.
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body><h1>Already broken</h1><script>setTimeout(function () { throw new Error("pre-existing bug"); }, 0);</script></body></html>',
          );
          return;
        }
        if (req.url === '/storage-only') {
          // Only breaks when storage throws, so the storage scenario must still get the blame.
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            '<!doctype html><html><body><h1>Storage only</h1><script>window.localStorage.setItem("k", "v");</script></body></html>',
          );
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });

      const browserSession = createBrowserSession();
      try {
        const fastCheck = createClientStateTortureCheck({
          slow3gLatencyMs: 50,
          slow3gThroughputBps: 200 * 1024,
          cpuThrottleRate: 2,
          elevatorNavTimeoutMs: 10_000,
          elevatorRenderWaitMs: 3_000,
        });

        const preExisting = await fastCheck.run({
          targetPath: '/tmp/browser-baseline-error',
          localUrl: url,
          browserSession,
          discoveredRoutes: ['/already-broken'],
          discovery: makePageDiscovery(['/already-broken'], '/tmp/browser-baseline-error'),
        });
        expect(preExisting.passed).toBe(true);
        expect(JSON.stringify(preExisting)).not.toContain('pre-existing bug');

        const storageOnly = await fastCheck.run({
          targetPath: '/tmp/browser-storage-only',
          localUrl: url,
          browserSession,
          discoveredRoutes: ['/storage-only'],
          discovery: makePageDiscovery(['/storage-only'], '/tmp/browser-storage-only'),
        });
        expect(storageOnly.passed).toBe(false);
        expect(storageOnly.evidence).toContain('QuotaExceededError');
      } finally {
        await browserSession.close();
      }
    },
    90_000,
  );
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

        // The file-based rule checks only apply when discovery lists the project files, which the
        // Next.js-only discovery used here does not. Every check that applies must have run.
        expect(results).toHaveLength(
          DEFAULT_CHECK_PLUGINS.filter((plugin) => plugin.appliesTo?.(ctx) !== false).length,
        );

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
        expect(serializedAll).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');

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
