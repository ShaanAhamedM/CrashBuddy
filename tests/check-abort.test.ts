import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { idorCrossAccountCheck } from '../src/checks/auth/idor-cross-account.js';
import { privateCacheHeadersCheck } from '../src/checks/auth/private-cache-headers.js';
import { clientBundleLeaksCheck } from '../src/checks/browser/client-bundle-leaks.js';
import { clientStateTortureCheck } from '../src/checks/browser/client-state-torture.js';
import { interactiveUiChaosCheck } from '../src/checks/browser/interactive-ui-chaos.js';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { mobileAndNetworkChaosCheck } from '../src/checks/browser/mobile-and-network-chaos.js';
import { pageHealthAndHydrationCheck } from '../src/checks/browser/page-health-and-hydration.js';
import { memoryAndEventLoopCheck } from '../src/checks/cage/memory-and-event-loop.js';
import { nPlusOneWaterfallCheck } from '../src/checks/cage/n-plus-one-waterfall.js';
import { outboundApiChaosCheck } from '../src/checks/cage/outbound-api-chaos.js';
import { readOnlyFilesystemCheck } from '../src/checks/cage/read-only-filesystem.js';
import { apiLoadStabilityCheck } from '../src/checks/load/api-load-stability.js';
import { createDoubleSpendRaceCheck } from '../src/checks/load/double-spend-race.js';
import { createMissingRateLimitCheck } from '../src/checks/load/missing-rate-limit.js';
import { createUnboundedPayloadSizeCheck } from '../src/checks/load/unbounded-payload-size.js';
import { corsAndHeadersCheck } from '../src/checks/runtime/cors-and-headers.js';
import { failOpenProxyBypassCheck } from '../src/checks/runtime/fail-open-proxy-bypass.js';
import { malformedJsonStackLeakCheck } from '../src/checks/runtime/malformed-json-stack-leak.js';
import { openAdminRoutesCheck } from '../src/checks/runtime/open-admin-routes.js';
import { unverifiedWebhooksCheck } from '../src/checks/runtime/unverified-webhooks.js';
import { abruptTcpDisconnectCheck } from '../src/checks/torture/abrupt-tcp-disconnect.js';
import { parserAndRedosBombsCheck } from '../src/checks/torture/parser-and-redos-bombs.js';
import { rscOverfetchLeakCheck } from '../src/checks/torture/rsc-overfetch-leak.js';
import { createSinglePacketRaceCheck } from '../src/checks/torture/single-packet-race.js';
import { createAbortError, isSignalAborted, throwIfAborted } from '../src/core/abort.js';
import { CageController } from '../src/harness/cage-controller.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const ABORT_DELAY_MS = 100;
const MAX_ABORT_SETTLE_MS = 2_000;

interface HangingServerHandle {
  readonly server: Server;
  readonly url: string;
  readonly openSockets: ReadonlySet<Socket>;
}

const activeServers: HangingServerHandle[] = [];
const activeCages: CageController[] = [];

async function startHangingServer(options?: {
  readonly onRequest?: (req: IncomingMessage, res: ServerResponse) => void;
  readonly holdCheckContinue?: boolean;
}): Promise<HangingServerHandle> {
  const openSockets = new Set<Socket>();
  const server = createServer((req, res) => {
    if (options?.onRequest !== undefined) {
      options.onRequest(req, res);
      return;
    }
    // Deliberately never respond so every probe stalls until aborted.
  });

  if (options?.holdCheckContinue === true) {
    server.on('checkContinue', (_req, _res) => {
      // Deliberately withhold 100 Continue and any response.
    });
  }

  server.on('connection', (socket: Socket) => {
    openSockets.add(socket);
    socket.once('close', () => {
      openSockets.delete(socket);
    });
  });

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

  const handle: HangingServerHandle = {
    server,
    url: `http://127.0.0.1:${String(port)}`,
    openSockets,
  };
  activeServers.push(handle);
  return handle;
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

async function assertCheckAbortsPromptly(
  plugin: CheckPlugin,
  buildContext: (signal: AbortSignal) => CheckContext,
  options?: {
    readonly abortDelayMs?: number;
    readonly maxSettleMs?: number;
    readonly reason?: Error;
  },
): Promise<{ readonly error: Error; readonly elapsedMs: number }> {
  const controller = new AbortController();
  const delayMs = options?.abortDelayMs ?? ABORT_DELAY_MS;
  const maxSettleMs = options?.maxSettleMs ?? MAX_ABORT_SETTLE_MS;
  const reason = options?.reason ?? new Error('test-audit-aborted');

  const startedAt = performance.now();
  const timer = setTimeout(() => {
    controller.abort(reason);
  }, delayMs);
  timer.unref();

  let settledResult: CheckResult | undefined;
  let caughtError: unknown;
  try {
    settledResult = await plugin.run(buildContext(controller.signal));
  } catch (err: unknown) {
    caughtError = err;
  } finally {
    clearTimeout(timer);
  }

  const elapsed = Math.round(performance.now() - startedAt);
  expect(
    settledResult,
    `Check "${plugin.id}" resolved with a CheckResult instead of aborting: ${JSON.stringify(settledResult)}`,
  ).toBeUndefined();
  expect(caughtError, `Expected check "${plugin.id}" to reject on abort`).toBeInstanceOf(Error);
  expect(
    elapsed,
    `Expected check "${plugin.id}" to settle under ${String(maxSettleMs)}ms, took ${String(elapsed)}ms`,
  ).toBeLessThan(maxSettleMs);

  if (!(caughtError instanceof Error)) {
    throw new Error(`Expected Error rejection from "${plugin.id}", got ${String(caughtError)}`);
  }

  return { error: caughtError, elapsedMs: elapsed };
}

afterEach(async () => {
  while (activeCages.length > 0) {
    const cage = activeCages.pop();
    if (cage !== undefined) {
      await cage.cleanup();
    }
  }
  while (activeServers.length > 0) {
    const handle = activeServers.pop();
    if (handle !== undefined) {
      for (const socket of handle.openSockets) {
        socket.destroy();
      }
      handle.server.closeAllConnections();
      await new Promise<void>((resolveClose) => {
        handle.server.close(() => resolveClose());
      });
    }
  }
  await cleanupTempDirs();
});

describe('shared abort helper module (src/core/abort.ts)', () => {
  it('detects abort state accurately via isSignalAborted', () => {
    expect(isSignalAborted(undefined)).toBe(false);

    const controller = new AbortController();
    expect(isSignalAborted(controller.signal)).toBe(false);

    controller.abort();
    expect(isSignalAborted(controller.signal)).toBe(true);
  });

  it('extracts Error reasons, wraps non-empty strings, and falls back cleanly in createAbortError', () => {
    const customErr = new Error('custom-abort-reason');
    const errCtrl = new AbortController();
    errCtrl.abort(customErr);
    expect(createAbortError(errCtrl.signal, 'fallback')).toBe(customErr);

    const defaultCtrl = new AbortController();
    defaultCtrl.abort();
    const defaultErr = createAbortError(defaultCtrl.signal, 'fallback');
    expect(defaultErr).toBeInstanceOf(Error);
    expect(defaultErr.name).toBe('AbortError');

    const strCtrl = new AbortController();
    strCtrl.abort('cancelled by user');
    const strErr = createAbortError(strCtrl.signal, 'fallback');
    expect(strErr).toBeInstanceOf(Error);
    expect(strErr.message).toBe('cancelled by user');

    const blankCtrl = new AbortController();
    blankCtrl.abort('   ');
    expect(createAbortError(blankCtrl.signal, 'custom fallback').message).toBe('custom fallback');

    const numCtrl = new AbortController();
    numCtrl.abort(42);
    expect(createAbortError(numCtrl.signal, 'numeric fallback').message).toBe('numeric fallback');

    expect(createAbortError(undefined).message).toBe('Operation aborted.');
    expect(createAbortError(undefined, 'explicit fallback').message).toBe('explicit fallback');
  });

  it('throws only when aborted in throwIfAborted', () => {
    expect(() => throwIfAborted(undefined)).not.toThrow();

    const active = new AbortController();
    expect(() => throwIfAborted(active.signal, 'should not throw')).not.toThrow();

    const customErr = new Error('stopped early');
    active.abort(customErr);
    expect(() => throwIfAborted(active.signal, 'fallback')).toThrow(customErr);

    const emptyStrCtrl = new AbortController();
    emptyStrCtrl.abort('');
    expect(() => throwIfAborted(emptyStrCtrl.signal, 'check stopped')).toThrowError(
      'check stopped',
    );
  });
});

describe('auth, runtime, load, cage, and torture checks abort promptly against a hanging server', () => {
  it('aborts auth/idor-cross-account during owned-route probes and auto-discovery list probes', async () => {
    const { url } = await startHangingServer();
    const auth = {
      userA: {
        headers: { authorization: 'Bearer user-a-token' },
        ownedRoutes: ['/api/orders/1'],
      },
      userB: {
        headers: { authorization: 'Bearer user-b-token' },
      },
    };

    const ownedAbort = await assertCheckAbortsPromptly(idorCrossAccountCheck, (signal) => ({
      targetPath: '/tmp/abort-idor',
      localUrl: url,
      auth,
      signal,
      discoveredRoutes: ['/api/orders/1'],
      discovery: makeDiscovery('/tmp/abort-idor'),
    }));
    expect(ownedAbort.error.message).toContain('test-audit-aborted');

    // Also verify auto-discovery phase (/api/orders list + /api/orders/[id]) aborts cleanly.
    const discoveryAbort = await assertCheckAbortsPromptly(idorCrossAccountCheck, (signal) => ({
      targetPath: '/tmp/abort-idor-list',
      localUrl: url,
      auth: {
        userA: { headers: { authorization: 'Bearer user-a-token' } },
        userB: { headers: { authorization: 'Bearer user-b-token' } },
      },
      signal,
      discoveredRoutes: ['/api/orders', '/api/orders/[id]'],
      discovery: makeDiscovery('/tmp/abort-idor-list', {
        apiRoutes: [
          { urlPath: '/api/orders', filePath: 'src/app/api/orders/route.ts', router: 'app', methods: ['GET'] },
          { urlPath: '/api/orders/[id]', filePath: 'src/app/api/orders/[id]/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    }));
    expect(discoveryAbort.error.message).toContain('test-audit-aborted');
  });

  it('aborts auth/private-cache-headers promptly against a hanging server', async () => {
    const { url } = await startHangingServer();
    const { error } = await assertCheckAbortsPromptly(privateCacheHeadersCheck, (signal) => ({
      targetPath: '/tmp/abort-cache',
      localUrl: url,
      auth: {
        userA: {
          headers: { cookie: 'session=user-a' },
          ownedRoutes: ['/api/profile'],
        },
      },
      signal,
      discoveredRoutes: ['/api/profile'],
      discovery: makeDiscovery('/tmp/abort-cache', {
        apiRoutes: [
          { urlPath: '/api/profile', filePath: 'src/app/api/profile/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    }));
    expect(error.message).toContain('test-audit-aborted');
  });

  it('aborts config/cors-and-headers promptly against a hanging server', async () => {
    const { url } = await startHangingServer();
    const { error } = await assertCheckAbortsPromptly(corsAndHeadersCheck, (signal) => ({
      targetPath: '/tmp/abort-cors',
      localUrl: url,
      signal,
      discoveredRoutes: ['/', '/api/data'],
      discovery: makeDiscovery('/tmp/abort-cors', {
        apiRoutes: [
          { urlPath: '/api/data', filePath: 'src/app/api/data/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    }));
    expect(error.message).toContain('test-audit-aborted');
  });

  it('aborts auth/fail-open-proxy-bypass during baseline and bypass-header phases', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'middleware.ts': 'export const config = { matcher: ["/dashboard"] };\n',
    });

    const hanging = await startHangingServer();
    const baselineAbort = await assertCheckAbortsPromptly(failOpenProxyBypassCheck, (signal) => ({
      targetPath: dir,
      localUrl: hanging.url,
      signal,
      discoveredRoutes: ['/dashboard'],
      discovery: makeDiscovery(dir, {
        proxyFile: 'middleware.ts',
        pageRoutes: [
          { urlPath: '/dashboard', filePath: 'src/app/dashboard/page.tsx', router: 'app', isDynamic: false },
        ],
      }),
    }));
    expect(baselineAbort.error.message).toContain('test-audit-aborted');

    // Also verify phase 2 (bypass header probe) aborts when baseline returns 401 and bypass probe hangs.
    let requestCount = 0;
    const phase2Server = await startHangingServer({
      onRequest: (_req, res) => {
        requestCount += 1;
        if (requestCount === 1) {
          res.writeHead(401);
          res.end('Unauthorized');
        }
        // Subsequent bypass-header probes hang forever.
      },
    });
    const phase2Abort = await assertCheckAbortsPromptly(failOpenProxyBypassCheck, (signal) => ({
      targetPath: dir,
      localUrl: phase2Server.url,
      signal,
      discoveredRoutes: ['/dashboard'],
      discovery: makeDiscovery(dir, {
        proxyFile: 'middleware.ts',
        pageRoutes: [
          { urlPath: '/dashboard', filePath: 'src/app/dashboard/page.tsx', router: 'app', isDynamic: false },
        ],
      }),
    }));
    expect(phase2Abort.error.message).toContain('test-audit-aborted');
  });

  it('aborts chaos/malformed-json-stack-leak promptly against a hanging server', async () => {
    const { url } = await startHangingServer();
    const { error } = await assertCheckAbortsPromptly(malformedJsonStackLeakCheck, (signal) => ({
      targetPath: '/tmp/abort-malformed',
      localUrl: url,
      signal,
      discoveredRoutes: ['/api/items'],
      discovery: makeDiscovery('/tmp/abort-malformed', {
        apiRoutes: [
          { urlPath: '/api/items', filePath: 'src/app/api/items/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(error.message).toContain('test-audit-aborted');
  });

  it('aborts auth/open-admin-routes promptly without reporting admin route as open', async () => {
    const { url } = await startHangingServer();
    const { error } = await assertCheckAbortsPromptly(openAdminRoutesCheck, (signal) => ({
      targetPath: '/tmp/abort-admin',
      localUrl: url,
      signal,
      discoveredRoutes: ['/admin/dashboard'],
      discovery: makeDiscovery('/tmp/abort-admin', {
        pageRoutes: [
          { urlPath: '/admin/dashboard', filePath: 'src/app/admin/dashboard/page.tsx', router: 'app', isDynamic: false },
        ],
      }),
    }));
    expect(error.message).toContain('test-audit-aborted');
  });

  it('aborts auth/unverified-webhooks during both initial JSON probe and 415 form retry', async () => {
    const hanging = await startHangingServer();
    const jsonAbort = await assertCheckAbortsPromptly(unverifiedWebhooksCheck, (signal) => ({
      targetPath: '/tmp/abort-webhook',
      localUrl: hanging.url,
      signal,
      discoveredRoutes: ['/api/webhooks/stripe'],
      discovery: makeDiscovery('/tmp/abort-webhook', {
        apiRoutes: [
          { urlPath: '/api/webhooks/stripe', filePath: 'src/app/api/webhooks/stripe/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(jsonAbort.error.message).toContain('test-audit-aborted');

    // Return 415 for JSON, then hang on the form-urlencoded retry.
    const retryServer = await startHangingServer({
      onRequest: (req, res) => {
        if ((req.headers['content-type'] ?? '').includes('application/json')) {
          res.writeHead(415);
          res.end('Unsupported Media Type');
        }
      },
    });
    const retryAbort = await assertCheckAbortsPromptly(unverifiedWebhooksCheck, (signal) => ({
      targetPath: '/tmp/abort-webhook-retry',
      localUrl: retryServer.url,
      signal,
      discoveredRoutes: ['/api/webhooks/twilio'],
      discovery: makeDiscovery('/tmp/abort-webhook-retry', {
        apiRoutes: [
          { urlPath: '/api/webhooks/twilio', filePath: 'src/app/api/webhooks/twilio/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(retryAbort.error.message).toContain('test-audit-aborted');
  });

  it('aborts concurrency/api-load-stability promptly against a hanging server', async () => {
    const { url } = await startHangingServer();
    const { error } = await assertCheckAbortsPromptly(apiLoadStabilityCheck, (signal) => ({
      targetPath: '/tmp/abort-load',
      localUrl: url,
      signal,
      discoveredRoutes: ['/'],
      discovery: makeDiscovery('/tmp/abort-load'),
    }));
    expect(error.message).toMatch(/aborted/i);
  });

  it('aborts concurrency/double-spend-race during synchronized burst and follow-up probe', async () => {
    const raceCheck = createDoubleSpendRaceCheck({ concurrency: 4 });
    const hanging = await startHangingServer();
    const burstAbort = await assertCheckAbortsPromptly(raceCheck, (signal) => ({
      targetPath: '/tmp/abort-race',
      localUrl: hanging.url,
      signal,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/abort-race', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'src/app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(burstAbort.error.message).toContain('test-audit-aborted');

    // Reply 200 to the 4 burst requests, then hang on the 5th (sequential follow-up) probe.
    let count = 0;
    const followUpHangServer = await startHangingServer({
      onRequest: (_req, res) => {
        count += 1;
        if (count <= 4) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        }
      },
    });
    const followUpAbort = await assertCheckAbortsPromptly(raceCheck, (signal) => ({
      targetPath: '/tmp/abort-race-followup',
      localUrl: followUpHangServer.url,
      signal,
      discoveredRoutes: ['/api/redeem'],
      discovery: makeDiscovery('/tmp/abort-race-followup', {
        apiRoutes: [
          { urlPath: '/api/redeem', filePath: 'src/app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(followUpAbort.error.message).toContain('test-audit-aborted');
  });

  it('aborts concurrency/missing-rate-limit during autocannon burst and follow-up probe without false finding', async () => {
    const rateLimitCheck = createMissingRateLimitCheck({ connections: 2, amount: 10 });
    const hanging = await startHangingServer();
    const burstAbort = await assertCheckAbortsPromptly(rateLimitCheck, (signal) => ({
      targetPath: '/tmp/abort-ratelimit',
      localUrl: hanging.url,
      signal,
      discoveredRoutes: ['/api/login'],
      discovery: makeDiscovery('/tmp/abort-ratelimit', {
        apiRoutes: [
          { urlPath: '/api/login', filePath: 'src/app/api/login/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(burstAbort.error.message).toMatch(/aborted/i);

    // Reply 200 to the 10 burst requests, then hang on the follow-up probeHttp call and abort once it starts.
    let count = 0;
    const followUpController = new AbortController();
    let followUpAbortTimer: NodeJS.Timeout | undefined;
    const followUpServer = await startHangingServer({
      onRequest: (_req, res) => {
        count += 1;
        if (count <= 10) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        // Request #11 is the sequential follow-up probeHttp; hang and abort after 50ms.
        if (followUpAbortTimer === undefined) {
          followUpAbortTimer = setTimeout(() => {
            followUpController.abort(new Error('test-followup-aborted'));
          }, 50);
          followUpAbortTimer.unref();
        }
      },
    });
    const followUpStartedAt = performance.now();
    try {
      await expect(
        rateLimitCheck.run({
          targetPath: '/tmp/abort-ratelimit-followup',
          localUrl: followUpServer.url,
          signal: followUpController.signal,
          discoveredRoutes: ['/api/login'],
          discovery: makeDiscovery('/tmp/abort-ratelimit-followup', {
            apiRoutes: [
              { urlPath: '/api/login', filePath: 'src/app/api/login/route.ts', router: 'app', methods: ['POST'] },
            ],
          }),
        }),
      ).rejects.toThrow(/test-followup-aborted/);
    } finally {
      if (followUpAbortTimer !== undefined) {
        clearTimeout(followUpAbortTimer);
      }
    }
    expect(count).toBeGreaterThanOrEqual(11);
    expect(performance.now() - followUpStartedAt).toBeLessThan(MAX_ABORT_SETTLE_MS);
  });

  it('aborts chaos/unbounded-payload-size during 100-continue wait and mid-5MB upload and closes sockets', async () => {
    const payloadCheck = createUnboundedPayloadSizeCheck({
      payloadBytes: 5 * 1024 * 1024,
      timeoutMs: 10_000,
    });

    // 1. Server withholds 100 Continue completely.
    const continueHang = await startHangingServer({ holdCheckContinue: true });
    const waitAbort = await assertCheckAbortsPromptly(payloadCheck, (signal) => ({
      targetPath: '/tmp/abort-payload-continue',
      localUrl: continueHang.url,
      signal,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/abort-payload-continue', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'src/app/api/upload/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(waitAbort.error.message).toContain('test-audit-aborted');
    await new Promise((r) => setTimeout(r, 80));
    expect(continueHang.openSockets.size).toBe(0);

    // 2. Server consumes the 5 MB streaming upload (Node auto-sends 100 Continue) and never replies.
    const streamingHang = await startHangingServer({
      onRequest: (req) => {
        req.resume();
      },
    });
    const streamAbort = await assertCheckAbortsPromptly(payloadCheck, (signal) => ({
      targetPath: '/tmp/abort-payload-stream',
      localUrl: streamingHang.url,
      signal,
      discoveredRoutes: ['/api/upload'],
      discovery: makeDiscovery('/tmp/abort-payload-stream', {
        apiRoutes: [
          { urlPath: '/api/upload', filePath: 'src/app/api/upload/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(streamAbort.error.message).toContain('test-audit-aborted');
    await new Promise((r) => setTimeout(r, 80));
    expect(streamingHang.openSockets.size).toBe(0);
  });

  it('aborts all four cage checks promptly against a hanging server', async () => {
    const projectDir = await createTempDir();
    const cage = await CageController.create({ rootDir: projectDir });
    activeCages.push(cage);
    const { url } = await startHangingServer();

    const discovery = makeDiscovery(projectDir, {
      apiRoutes: [
        { urlPath: '/api/export', filePath: 'src/app/api/export/route.ts', router: 'app', methods: ['GET', 'POST'] },
      ],
    });

    const memAbort = await assertCheckAbortsPromptly(memoryAndEventLoopCheck, (signal) => ({
      targetPath: projectDir,
      localUrl: url,
      cage,
      signal,
      discoveredRoutes: ['/api/export'],
      discovery,
    }));
    expect(memAbort.error.message).toMatch(/aborted/i);

    const waterfallAbort = await assertCheckAbortsPromptly(nPlusOneWaterfallCheck, (signal) => ({
      targetPath: projectDir,
      localUrl: url,
      cage,
      signal,
      discoveredRoutes: ['/api/export'],
      discovery,
    }));
    expect(waterfallAbort.error.message).toContain('test-audit-aborted');

    const chaosAbort = await assertCheckAbortsPromptly(outboundApiChaosCheck, (signal) => ({
      targetPath: projectDir,
      localUrl: url,
      cage,
      signal,
      discoveredRoutes: ['/api/export'],
      discovery,
    }));
    expect(chaosAbort.error.message).toContain('test-audit-aborted');

    const roFsAbort = await assertCheckAbortsPromptly(readOnlyFilesystemCheck, (signal) => ({
      targetPath: projectDir,
      localUrl: url,
      cage,
      signal,
      discoveredRoutes: ['/api/export'],
      discovery,
    }));
    expect(roFsAbort.error.message).toContain('test-audit-aborted');
  });

  it('aborts all four torture checks promptly against a hanging server after helper migration', async () => {
    const { url } = await startHangingServer();

    const singlePacketAbort = await assertCheckAbortsPromptly(
      createSinglePacketRaceCheck({ concurrency: 4 }),
      (signal) => ({
        targetPath: '/tmp/abort-sp',
        localUrl: url,
        signal,
        discoveredRoutes: ['/api/redeem'],
        discovery: makeDiscovery('/tmp/abort-sp', {
          apiRoutes: [
            { urlPath: '/api/redeem', filePath: 'src/app/api/redeem/route.ts', router: 'app', methods: ['POST'] },
          ],
        }),
      }),
    );
    expect(singlePacketAbort.error.message).toContain('test-audit-aborted');

    const disconnectAbort = await assertCheckAbortsPromptly(abruptTcpDisconnectCheck, (signal) => ({
      targetPath: '/tmp/abort-disconnect',
      localUrl: url,
      signal,
      discoveredRoutes: ['/api/submit'],
      discovery: makeDiscovery('/tmp/abort-disconnect', {
        apiRoutes: [
          { urlPath: '/api/submit', filePath: 'src/app/api/submit/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(disconnectAbort.error.message).toContain('test-audit-aborted');

    const rscAbort = await assertCheckAbortsPromptly(rscOverfetchLeakCheck, (signal) => ({
      targetPath: '/tmp/abort-rsc',
      localUrl: url,
      signal,
      discoveredRoutes: ['/'],
      discovery: makeDiscovery('/tmp/abort-rsc'),
    }));
    expect(rscAbort.error.message).toContain('test-audit-aborted');

    const parserAbort = await assertCheckAbortsPromptly(parserAndRedosBombsCheck, (signal) => ({
      targetPath: '/tmp/abort-parser',
      localUrl: url,
      signal,
      discoveredRoutes: ['/api/search'],
      discovery: makeDiscovery('/tmp/abort-parser', {
        apiRoutes: [
          { urlPath: '/api/search', filePath: 'src/app/api/search/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    }));
    expect(parserAbort.error.message).toContain('test-audit-aborted');
  });
});

describe('browser checks abort promptly against a hanging server', () => {
  it(
    'aborts all five browser checks promptly without leaking security findings or contexts',
    async () => {
      const { url } = await startHangingServer();
      const browserSession: BrowserSession = createBrowserSession();

      try {
        // Pre-warm headless Chromium once so browser launch overhead is excluded from abort timing.
        await browserSession.withPage(async () => undefined);

        const browserChecks: readonly CheckPlugin[] = [
          pageHealthAndHydrationCheck,
          clientBundleLeaksCheck,
          interactiveUiChaosCheck,
          mobileAndNetworkChaosCheck,
          clientStateTortureCheck,
        ];

        for (const check of browserChecks) {
          const { error } = await assertCheckAbortsPromptly(check, (signal) => ({
            targetPath: '/tmp/abort-browser',
            localUrl: url,
            browserSession,
            signal,
            discoveredRoutes: ['/'],
            discovery: makeDiscovery('/tmp/abort-browser', {
              pageRoutes: [
                { urlPath: '/', filePath: 'src/app/page.tsx', router: 'app', isDynamic: false },
              ],
            }),
          }));
          expect(error.message).toContain('test-audit-aborted');
        }
      } finally {
        await browserSession.close();
      }
    },
    30_000,
  );
});
