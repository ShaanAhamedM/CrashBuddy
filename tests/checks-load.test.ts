import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDefaultChecks } from '../src/checks/index.js';
import { createApiLoadStabilityCheck } from '../src/checks/load/api-load-stability.js';
import { runAutocannonBurst } from '../src/checks/load/autocannon-runner.js';
import {
  createDoubleSpendRaceCheck,
  doubleSpendRaceCheck,
} from '../src/checks/load/double-spend-race.js';
import { isLoopbackHostname, requireLoadTargetUrl } from '../src/checks/load/local-guard.js';
import { createMissingRateLimitCheck } from '../src/checks/load/missing-rate-limit.js';
import { createUnboundedPayloadSizeCheck } from '../src/checks/load/unbounded-payload-size.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';
import { cleanupMockServers, startMockServer, trackMockServer } from './helpers/mock-server.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');

function makeDiscovery(
  rootDir: string,
  overrides: Partial<DiscoveredProject> = {},
): DiscoveredProject {
  return {
    ...createEmptyDiscovery(rootDir),
    isNextJs: true,
    routerType: 'app',
    ...overrides,
  };
}

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const match = results.find((result) => result.id === id);
  expect(match, `Expected check result for ${id}`).toBeDefined();
  if (match === undefined) {
    throw new Error(`Missing check result for ${id}`);
  }
  return match;
}

afterEach(async () => {
  await cleanupMockServers();
  await cleanupTempDirs();
});

describe('local-only load safety guard', () => {
  it('recognizes full IPv4/IPv6 loopback ranges and rejects bypass attempts and malformed brackets', () => {
    for (const valid of [
      '127.0.0.1',
      '127.0.0.2',
      '127.255.255.254',
      'localhost',
      'LOCALHOST.',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
      '[0000:0000:0000:0000:0000:0000:0000:0001]',
      '::ffff:127.0.0.1',
      '[::ffff:127.0.0.2]',
      '[::ffff:7f00:1]',
    ]) {
      expect(isLoopbackHostname(valid), `Expected loopback: ${valid}`).toBe(true);
    }

    for (const invalid of [
      '',
      'localhost.evil.com',
      'evil.localhost',
      '127.0.0.1.evil.com',
      '127.0.0.256',
      '[::1',
      '::1]',
      '[localhost]',
      '0.0.0.0',
      '::',
      '[::]',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      'example.com',
    ]) {
      expect(isLoopbackHostname(invalid), `Expected non-loopback: ${invalid}`).toBe(false);
    }
  });

  it('skips load checks for remote URLs unless --allow-remote-load is set', () => {
    for (const remoteUrl of [
      'https://prod.example.com',
      'http://localhost.evil.com:3000',
      'http://0.0.0.0:3000',
    ]) {
      const baseCtx: CheckContext = {
        targetPath: '/tmp/app',
        localUrl: remoteUrl,
        discoveredRoutes: [],
        discovery: makeDiscovery('/tmp/app'),
      };

      const blocked = requireLoadTargetUrl(baseCtx, 'concurrency/test', performance.now());
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.skippedResult.passed).toBe(true);
        expect(blocked.skippedResult.skipped).toBe(true);
        expect(blocked.skippedResult.severity).toBe('info');
        expect(blocked.skippedResult.summary).toContain('--allow-remote-load');
      }

      const allowed = requireLoadTargetUrl(
        { ...baseCtx, allowRemoteLoad: true },
        'concurrency/test',
        performance.now(),
      );
      expect(allowed.ok).toBe(true);
    }
  });

  it('allows loopback hosts including 127.0.0.2 and IPv6 without --allow-remote-load', () => {
    for (const localUrl of [
      'http://127.0.0.1:4000',
      'http://127.0.0.2:4000',
      'http://localhost:3000',
      'http://[::1]:3000',
      'http://[::ffff:127.0.0.1]:3000',
    ]) {
      const check = requireLoadTargetUrl(
        {
          targetPath: '/tmp/app',
          localUrl,
          discoveredRoutes: [],
          discovery: makeDiscovery('/tmp/app'),
        },
        'concurrency/test',
        performance.now(),
      );
      expect(check.ok, `Expected allowed: ${localUrl}`).toBe(true);
    }
  });
});

describe('autocannon-runner safety and option validation', () => {
  it('validates burst options and rejects invalid values upfront', async () => {
    await expect(
      runAutocannonBurst({ baseUrl: 'http://127.0.0.1:3000', path: '/', connections: 0, amount: 5 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      runAutocannonBurst({ baseUrl: 'http://127.0.0.1:3000', path: '/', connections: 2, amount: 0 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      runAutocannonBurst({
        baseUrl: 'http://127.0.0.1:3000',
        path: '/',
        connections: 2,
        timeoutSeconds: 0,
      }),
    ).rejects.toThrowError(RangeError);
    expect(() => createDoubleSpendRaceCheck({ concurrency: 1 })).toThrowError(RangeError);
    expect(() => createMissingRateLimitCheck({ connections: 0 })).toThrowError(RangeError);
    expect(() => createUnboundedPayloadSizeCheck({ payloadBytes: 0 })).toThrowError(RangeError);
    expect(() => createApiLoadStabilityCheck({ durationSeconds: 0 })).toThrowError(RangeError);
  });

  it('aborts hung autocannon bursts via overallTimeoutMs and caller AbortSignal cleanly', async () => {
    const { url } = await startMockServer((_req, _res) => {
      // Deliberately never reply to verify watchdog abort and socket teardown.
    });

    await expect(
      runAutocannonBurst({
        baseUrl: url,
        path: '/',
        connections: 2,
        amount: 20,
        timeoutSeconds: 5,
        overallTimeoutMs: 200,
      }),
    ).rejects.toThrowError(/timed out after 200ms/);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 120);
    await expect(
      runAutocannonBurst({
        baseUrl: url,
        path: '/',
        connections: 2,
        amount: 20,
        timeoutSeconds: 5,
        overallTimeoutMs: 5_000,
        signal: ac.signal,
      }),
    ).rejects.toThrowError(/aborted/);
  });
});

describe('concurrency, rate-limit, payload, and load checks against mock servers', () => {
  it('missing-rate-limit passes when 429 is enforced, skips logout/session routes, and ignores Retry-After on 200', async () => {
    let limitedCount = 0;
    const limited = await startMockServer((_req, res) => {
      limitedCount += 1;
      if (limitedCount > 5) {
        res.writeHead(429, { 'retry-after': '60', 'x-ratelimit-remaining': '0' });
        res.end('Too Many Requests');
        return;
      }
      res.writeHead(401);
      res.end('Invalid password');
    });

    const check = createMissingRateLimitCheck({ connections: 4, amount: 12, timeoutSeconds: 5 });
    const passResult = await check.run({
      targetPath: '/tmp/app',
      localUrl: limited.url,
      discoveredRoutes: ['/api/login', '/api/auth/logout', '/api/auth/session'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'app/api/login/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/auth/logout', filePath: 'app/api/auth/logout/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/auth/session', filePath: 'app/api/auth/session/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);
    expect(passResult.evidence).not.toContain('/api/auth/logout');
    expect(passResult.evidence).not.toContain('/api/auth/session');

    // A 200 OK response with a spurious Retry-After header must NOT bypass rate-limit detection.
    const unlimited = await startMockServer((_req, res) => {
      res.writeHead(200, { 'retry-after': '10' });
      res.end('ok');
    });

    const failResult = await check.run({
      targetPath: '/tmp/app',
      localUrl: unlimited.url,
      discoveredRoutes: ['/api/login'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'app/api/login/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(failResult.passed).toBe(false);
    expect(failResult.severity).toBe('high');
    expect(failResult.evidence).toContain('0 HTTP 429');
  });

  it('double-spend-race avoids false positives on safe atomic multi-unit stores, idempotent handlers, and non-JSON responses', async () => {
    // 1. Safe atomic multi-unit wallet: starts at 100, deducts 25 atomically (4 succeed: 75, 50, 25, 0; 6 rejected).
    let atomicBalance = 100;
    const atomicMultiUnit = await startMockServer((_req, res) => {
      if (atomicBalance < 25) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Insufficient balance', walletBalance: atomicBalance }));
        return;
      }
      atomicBalance -= 25;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, walletBalance: atomicBalance }));
    });

    const atomicResult = await doubleSpendRaceCheck.run({
      targetPath: '/tmp/app',
      localUrl: atomicMultiUnit.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(atomicResult.passed).toBe(true);

    // 2. Truly idempotent endpoint returning identical state on every request + follow-up.
    const idempotentServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, walletBalance: 75, alreadyProcessed: true }));
    });

    const idempotentResult = await doubleSpendRaceCheck.run({
      targetPath: '/tmp/app',
      localUrl: idempotentServer.url,
      discoveredRoutes: ['/api/checkout'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/checkout', filePath: 'app/api/checkout/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(idempotentResult.passed).toBe(true);

    // 3. Non-JSON / broken-JSON 200 responses must never crash JSON parsing.
    const plainTextServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('{not valid json at all');
    });

    const plainTextResult = await doubleSpendRaceCheck.run({
      targetPath: '/tmp/app',
      localUrl: plainTextServer.url,
      discoveredRoutes: ['/api/claim'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/claim', filePath: 'app/api/claim/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(plainTextResult.passed).toBe(true);
  });

  it('double-spend-race catches over-deduction, lost-update collisions, and opaque single-use races without Victim-App constants', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'app/api/redeem/route.ts':
        'export async function POST(req: Request) { const { credits } = await req.json(); return Response.json({ credits }); }\n',
    });

    // 1. Over-deduction race + verify generic payload (no hardcoded 60 / SAVE50 / user-1).
    let seenBody = '';
    let racyBalance = 100;
    const racyServer = await startMockServer((req, res) => {
      let raw = '';
      req.on('data', (chunk: Buffer) => {
        raw += chunk.toString('utf8');
      });
      req.on('end', () => {
        if (seenBody === '') {
          seenBody = raw;
        }
        if (racyBalance < 25) {
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'Exhausted' }));
          return;
        }
        setTimeout(() => {
          racyBalance -= 25;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, walletBalance: racyBalance }));
        }, 25);
      });
    });

    const overDeductResult = await doubleSpendRaceCheck.run({
      targetPath: root,
      localUrl: racyServer.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery(root, {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(overDeductResult.passed).toBe(false);
    expect(overDeductResult.severity).toBe('critical');
    expect(seenBody).not.toContain('SAVE50');
    expect(seenBody).not.toContain('"user-1"');
    expect(seenBody).not.toContain(':60');
    expect(seenBody).toContain('"credits":');

    // 2. Lost-update collision without going negative (concurrent requests both read 100 and write 90; follow-up writes 80).
    let lostUpdateBalance = 100;
    const lostUpdateServer = await startMockServer((_req, res) => {
      const snapshot = lostUpdateBalance;
      setTimeout(() => {
        lostUpdateBalance = snapshot - 10;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, balance: lostUpdateBalance }));
      }, 25);
    });

    const lostUpdateResult = await createDoubleSpendRaceCheck({ concurrency: 4 }).run({
      targetPath: '/tmp/app',
      localUrl: lostUpdateServer.url,
      discoveredRoutes: ['/api/transfer'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/transfer', filePath: 'app/api/transfer/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(lostUpdateResult.passed).toBe(false);
    expect(lostUpdateResult.severity).toBe('critical');
    expect(lostUpdateResult.evidence).toContain('lost-update collision');

    // 3. Opaque single-use coupon race (non-JSON body, 0 rejections during burst, 409 on follow-up).
    let couponUsed = false;
    const couponServer = await startMockServer((_req, res) => {
      if (couponUsed) {
        res.writeHead(409, { 'content-type': 'text/plain' });
        res.end('Coupon already used');
        return;
      }
      setTimeout(() => {
        couponUsed = true;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('redeemed');
      }, 25);
    });

    const couponResult = await createDoubleSpendRaceCheck({ concurrency: 4 }).run({
      targetPath: '/tmp/app',
      localUrl: couponServer.url,
      discoveredRoutes: ['/api/coupon'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/coupon', filePath: 'app/api/coupon/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(couponResult.passed).toBe(false);
    expect(couponResult.severity).toBe('critical');
  });

  it('unbounded-payload-size handles 413, redirects, multi-method PUT, and servers that omit 100 Continue', async () => {
    // 1. Server that rejects POST with 413, redirects auth-protected route with 307, and does NOT emit 100 Continue on PUT.
    const server = createServer();
    trackMockServer(server);

    // Override checkContinue without calling res.writeContinue() to prove RFC 9110 fallback works!
    server.on('checkContinue', (req, res) => {
      if (req.url === '/api/upload' && req.method === 'POST') {
        res.writeHead(413, { connection: 'close' });
        res.end('Payload Too Large', () => req.destroy());
        return;
      }
      if (req.url === '/api/protected-upload') {
        res.writeHead(307, { location: '/login', connection: 'close' });
        res.end();
        return;
      }
      // Deliberately omit res.writeContinue() and wait for client fallback to stream body!
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sizeBytes: bytes }));
      });
    });

    const port = await new Promise<number>((resolvePort, rejectPort) => {
      server.once('error', rejectPort);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr === null || typeof addr !== 'object') {
          rejectPort(new Error('Expected TCP address'));
          return;
        }
        resolvePort(addr.port);
      });
    });
    const url = `http://127.0.0.1:${port}`;

    // Protected redirect + 413 POST should PASS.
    const smallPayloadCheck = createUnboundedPayloadSizeCheck({
      payloadBytes: 256 * 1024,
      timeoutMs: 3_000,
    });
    const passResult = await smallPayloadCheck.run({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/api/upload', '/api/protected-upload'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'app/api/upload/route.ts', router: 'app', methods: ['POST'] },
          {
            urlPath: '/api/protected-upload',
            filePath: 'app/api/protected-upload/route.ts',
            router: 'app',
            methods: ['POST'],
          },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);

    // PUT on the same route (where server omitted 100 Continue) must NOT deadlock and MUST fail as accepted!
    const failPutResult = await smallPayloadCheck.run({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          {
            urlPath: '/api/upload',
            filePath: 'app/api/upload/route.ts',
            router: 'app',
            methods: ['POST', 'PUT'],
          },
        ],
      }),
    });
    expect(failPutResult.passed).toBe(false);
    expect(failPutResult.severity).toBe('high');
    expect(failPutResult.evidence).toContain('PUT /api/upload');
    expect(failPutResult.evidence).not.toContain('POST /api/upload');
  });

  it('race and rate-limit checks report "not exercised" (skipped) instead of passing when no request reached the handler', async () => {
    // Login-protected route: every request is a 401, so no race can possibly be tested.
    const lockedServer = await startMockServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"login required"}');
    });
    const raceResult = await createDoubleSpendRaceCheck({ concurrency: 4 }).run({
      targetPath: '/tmp/app',
      localUrl: lockedServer.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(raceResult.passed).toBe(true);
    expect(raceResult.skipped).toBe(true);
    expect(raceResult.summary).toContain('could be exercised');
    expect(raceResult.evidence).toContain('POST /api/redeem (HTTP 401)');

    // Auth route that does not exist at the discovered path: every answer is a 404.
    const missingServer = await startMockServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    });
    const rateResult = await createMissingRateLimitCheck({ connections: 2, amount: 6, timeoutSeconds: 5 }).run({
      targetPath: '/tmp/app',
      localUrl: missingServer.url,
      discoveredRoutes: ['/api/login'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'app/api/login/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(rateResult.passed).toBe(true);
    expect(rateResult.skipped).toBe(true);
    expect(rateResult.summary).toContain('could be exercised');
    expect(rateResult.evidence).toContain('POST /api/login');

    // A route that really got a 401 on every wrong password without any 429 is still a rate-limit failure.
    const bruteForceServer = await startMockServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"wrong password"}');
    });
    const bruteForceResult = await createMissingRateLimitCheck({ connections: 2, amount: 6, timeoutSeconds: 5 }).run({
      targetPath: '/tmp/app',
      localUrl: bruteForceServer.url,
      discoveredRoutes: ['/api/login'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'app/api/login/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(bruteForceResult.passed).toBe(false);
    expect(bruteForceResult.severity).toBe('high');
  });

  it('unbounded-payload-size does not call a 2xx "accepted" when the server answered before the whole body was sent', async () => {
    const earlyServer = await startMockServer((_req, res) => {
      // Answers immediately and never reads the body.
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      res.end('{"ok":true}');
    });

    const bigPayloadCheck = createUnboundedPayloadSizeCheck({
      payloadBytes: 16 * 1024 * 1024,
      timeoutMs: 5_000,
    });
    const result = await bigPayloadCheck.run({
      targetPath: '/tmp/app',
      localUrl: earlyServer.url,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'app/api/upload/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });

    expect(result.passed).toBe(true);
    expect(result.summary).toContain('answered before the whole body was sent');
    expect(result.evidence).toContain('before the whole 16.0 MB body was sent');
  });

  it('api-load-stability reports req/s and p99 metrics and fails if new crash logs appear', async () => {
    const logs = new ServerLogSpy();
    let requestCounter = 0;
    const server = await startMockServer((_req, res) => {
      requestCounter += 1;
      res.writeHead(200);
      res.end('ok');
    });

    const loadCheck = createApiLoadStabilityCheck({
      connections: 4,
      durationSeconds: 1,
      timeoutSeconds: 5,
    });

    const passResult = await loadCheck.run({
      targetPath: '/tmp/app',
      localUrl: server.url,
      serverLogs: logs,
      discoveredRoutes: ['/', '/api/health'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/health', filePath: 'app/api/health/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);
    expect(passResult.evidence).toContain('req/s');
    expect(passResult.evidence).toContain('p99=');
    expect(requestCounter).toBeGreaterThan(0);

    const crashServer = await startMockServer((_req, res) => {
      logs.push('stderr', 'TypeError: Cannot read properties of undefined\n');
      res.writeHead(200);
      res.end('ok');
    });

    const crashResult = await loadCheck.run({
      targetPath: '/tmp/app',
      localUrl: crashServer.url,
      serverLogs: logs,
      discoveredRoutes: ['/'],
      discovery: makeDiscovery('/tmp/app'),
    });
    expect(crashResult.passed).toBe(false);
    expect(crashResult.severity).toBe('high');
    expect(crashResult.evidence).toContain('crash log line(s)');
  });
});

describe('Step 4B checks integration against test-fixtures/victim-app', () => {
  it(
    'catches planted Bugs 5, 6, and 8 and reports clean api-load-stability metrics',
    async () => {
      const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
      expect(discovery.isNextJs).toBe(true);

      let server: NextJsServerHandle | undefined;

      try {
        server = await startNextJsServer({
          rootDir: VICTIM_APP_DIR,
          startupTimeoutMs: 30_000,
        });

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
          ignoredRoutes: ['/api/reset'],
          skipBrowser: true,
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        // Bug 5: Double-Spend Race Condition on /api/redeem
        const doubleSpend = findResult(results, 'concurrency/double-spend-race');
        expect(doubleSpend.passed).toBe(false);
        expect(doubleSpend.severity).toBe('critical');
        expect(doubleSpend.evidence).toContain('/api/redeem');

        // Bug 6: Missing Rate Limit on /api/login
        const rateLimit = findResult(results, 'concurrency/missing-rate-limit');
        expect(rateLimit.passed).toBe(false);
        expect(rateLimit.severity).toBe('high');
        expect(rateLimit.evidence).toContain('/api/login');

        // Bug 8: Unbounded Payload Size on /api/upload
        const payloadSize = findResult(results, 'chaos/unbounded-payload-size');
        expect(payloadSize.passed).toBe(false);
        expect(payloadSize.severity).toBe('high');
        expect(payloadSize.evidence).toContain('/api/upload');

        // Load stability across '/' and '/api/profile'
        const loadStability = findResult(results, 'concurrency/api-load-stability');
        expect(loadStability.passed).toBe(true);
        expect(loadStability.severity).toBe('info');
        expect(loadStability.evidence).toContain('GET / ->');
        expect(loadStability.evidence).toContain('GET /api/profile ->');
        expect(loadStability.evidence).toContain('req/s');
        expect(loadStability.evidence).toContain('p99=');

        // Verify explicit check IDs rather than hardcoded counts so adding new checks does not break this test.
        // Derived from test-fixtures/victim-app/BUG_MANIFEST.md (with skipBrowser: true, no Cage, and no auth config).
        const expectedFailedIds = [
          'auth/open-admin-routes', // Bug 1
          'auth/unprotected-server-actions', // Bug 3
          'auth/unverified-webhooks', // Bug 4
          'concurrency/single-packet-race', // Bug 5
          'concurrency/double-spend-race', // Bug 5
          'concurrency/missing-rate-limit', // Bug 6
          'chaos/malformed-json-stack-leak', // Bug 7
          'chaos/unbounded-payload-size', // Bug 8
          'auth/fail-open-proxy-bypass', // Bug 9
          'config/leaked-client-secrets', // Bug 10
          'config/cors-and-headers', // Bug 11
          'auth/rsc-overfetch-leak', // Bug 16
          'chaos/parser-and-redos-bombs', // Bug 17
          'chaos/abrupt-tcp-disconnect', // Unhandled stream abort logs on mutable victim-app POST routes
        ] as const;

        const expectedPassedIds = [
          'config/workspace-sanity',
          'concurrency/api-load-stability',
        ] as const;

        const failedIds = new Set(
          results.filter((result) => !result.passed).map((result) => result.id),
        );
        const passedIds = new Set(
          results
            .filter((result) => result.passed && result.skipped !== true)
            .map((result) => result.id),
        );

        for (const id of expectedFailedIds) {
          expect(failedIds.has(id), `Expected "${id}" to fail on victim-app`).toBe(true);
        }
        for (const id of expectedPassedIds) {
          expect(passedIds.has(id), `Expected "${id}" to pass (unskipped) on victim-app`).toBe(
            true,
          );
        }

        const resetAfter = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetAfter.status).toBe(200);
      } finally {
        if (server !== undefined) {
          await server.stop();
        }
      }
    },
    90_000,
  );
});
