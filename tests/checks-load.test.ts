import { createServer, type RequestListener, type Server } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDefaultChecks } from '../src/checks/index.js';
import { createApiLoadStabilityCheck } from '../src/checks/load/api-load-stability.js';
import { doubleSpendRaceCheck } from '../src/checks/load/double-spend-race.js';
import { isLoopbackHostname, requireLoadTargetUrl } from '../src/checks/load/local-guard.js';
import { createMissingRateLimitCheck } from '../src/checks/load/missing-rate-limit.js';
import { unboundedPayloadSizeCheck } from '../src/checks/load/unbounded-payload-size.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const activeMockServers: Server[] = [];

async function startMockServer(
  handler: RequestListener,
): Promise<{ readonly url: string }> {
  const server = createServer(handler);
  activeMockServers.push(server);
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        rejectPort(new Error('Expected TCP server address'));
        return;
      }
      resolvePort(addr.port);
    });
  });
  return { url: `http://127.0.0.1:${port}` };
}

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
  while (activeMockServers.length > 0) {
    const server = activeMockServers.pop();
    if (server !== undefined && server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }
});

describe('local-only load safety guard', () => {
  it('recognizes loopback hostnames accurately', () => {
    expect(isLoopbackHostname('127.0.0.1')).toBe(true);
    expect(isLoopbackHostname('localhost')).toBe(true);
    expect(isLoopbackHostname('[::1]')).toBe(true);
    expect(isLoopbackHostname('::1')).toBe(true);
    expect(isLoopbackHostname('localhost.attacker.tld')).toBe(false);
    expect(isLoopbackHostname('example.com')).toBe(false);
  });

  it('skips load checks for remote URLs unless --allow-remote-load is set', () => {
    const baseCtx: CheckContext = {
      targetPath: '/tmp/app',
      localUrl: 'https://prod.example.com',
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
  });

  it('allows loopback hosts without --allow-remote-load', () => {
    for (const localUrl of [
      'http://127.0.0.1:4000',
      'http://localhost:3000',
      'http://[::1]:3000',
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
      expect(check.ok).toBe(true);
    }
  });
});

describe('concurrency, rate-limit, payload, and load checks against mock servers', () => {
  it('missing-rate-limit passes when 429 is enforced and fails when brute-force proceeds unchecked', async () => {
    let limitedCount = 0;
    const limited = await startMockServer((req, res) => {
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
      discoveredRoutes: ['/api/login'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'app/api/login/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);

    const unlimited = await startMockServer((_req, res) => {
      res.writeHead(401);
      res.end('Invalid password');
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
    expect(failResult.evidence).toContain('/api/login');
    expect(failResult.evidence).toContain('0 HTTP 429');
  });

  it('double-spend-race passes when atomic locking holds and fails on concurrent over-spend', async () => {
    let atomicBalance = 100;
    const atomicServer = await startMockServer((_req, res) => {
      if (atomicBalance < 60) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Insufficient balance', walletBalance: atomicBalance }));
        return;
      }
      atomicBalance -= 60;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, walletBalance: atomicBalance }));
    });

    const passResult = await doubleSpendRaceCheck.run({
      targetPath: '/tmp/app',
      localUrl: atomicServer.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);

    let racyBalance = 100;
    const racyServer = await startMockServer((_req, res) => {
      if (racyBalance < 60) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Exhausted' }));
        return;
      }
      setTimeout(() => {
        racyBalance -= 60;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, walletBalance: racyBalance }));
      }, 25);
    });

    const failResult = await doubleSpendRaceCheck.run({
      targetPath: '/tmp/app',
      localUrl: racyServer.url,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(failResult.passed).toBe(false);
    expect(failResult.severity).toBe('critical');
    expect(failResult.evidence).toContain('/api/redeem');
  });

  it('unbounded-payload-size passes on HTTP 413 rejection and fails when 5 MB body is accepted', async () => {
    const guarded = await startMockServer((req, res) => {
      const len = Number(req.headers['content-length'] ?? '0');
      if (len > 4.5 * 1024 * 1024) {
        res.writeHead(413, { connection: 'close' });
        res.end('Payload Too Large', () => {
          req.destroy();
        });
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const passResult = await unboundedPayloadSizeCheck.run({
      targetPath: '/tmp/app',
      localUrl: guarded.url,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'app/api/upload/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(passResult.passed).toBe(true);

    const unguarded = await startMockServer((req, res) => {
      let bytes = 0;
      req.on('data', (chunk: Buffer) => {
        bytes += chunk.byteLength;
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sizeBytes: bytes }));
      });
    });

    const failResult = await unboundedPayloadSizeCheck.run({
      targetPath: '/tmp/app',
      localUrl: unguarded.url,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'app/api/upload/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    });
    expect(failResult.passed).toBe(false);
    expect(failResult.severity).toBe('high');
    expect(failResult.evidence).toContain('POST /api/upload');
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

        const failed = results.filter((result) => !result.passed);
        const passed = results.filter((result) => result.passed && result.skipped !== true);
        expect(failed).toHaveLength(10);
        expect(passed).toHaveLength(2);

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
