import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { memoryAndEventLoopCheck } from '../src/checks/cage/memory-and-event-loop.js';
import { nPlusOneWaterfallCheck } from '../src/checks/cage/n-plus-one-waterfall.js';
import { outboundApiChaosCheck } from '../src/checks/cage/outbound-api-chaos.js';
import { readOnlyFilesystemCheck } from '../src/checks/cage/read-only-filesystem.js';
import { DEFAULT_CHECK_PLUGINS, registerDefaultChecks } from '../src/checks/index.js';
import { type AuditRunResult } from '../src/core/audit-runner.js';
import { formatFixDossier, formatJsonAuditReport, formatTargetedRerunCommand } from '../src/core/format-dossier.js';
import { formatAuditReport } from '../src/core/format-report.js';
import { CheckRegistry } from '../src/core/registry.js';
import { computeLaunchSurvivalVerdict } from '../src/core/survival-score.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import {
  CageController,
  validateCageMemoryLimitMb,
} from '../src/harness/cage-controller.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { findFreePort } from '../src/harness/port.js';
import { getActiveManagedProcessCount, spawnManagedProcess } from '../src/harness/process-tree.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');
const CAGE_AGENT_PATH = resolve(ROOT_DIR, 'dist', 'cage-agent.mjs');

const activeServers: HttpServer[] = [];
const tempDirs: string[] = [];
const controllersToCleanup: CageController[] = [];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const found = results.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`Missing check result for "${id}"`);
  }
  return found;
}

async function startMockHttpServer(
  handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void | Promise<void>,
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
        rejectPort(new Error('Expected TCP address from mock HTTP server.'));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return { url: `http://127.0.0.1:${port}` };
}

function makeApiDiscovery(
  routes: readonly { readonly path: string; readonly methods: readonly ('GET' | 'POST')[] }[],
  rootDir: string = '/tmp/cage-mock',
): DiscoveredProject {
  return {
    ...createEmptyDiscovery(rootDir),
    isNextJs: true,
    routerType: 'app',
    apiRoutes: routes.map((route) => ({
      urlPath: route.path,
      filePath: `src/app${route.path}/route.ts`,
      router: 'app',
      methods: route.methods,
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

  while (controllersToCleanup.length > 0) {
    const ctrl = controllersToCleanup.pop();
    if (ctrl !== undefined) {
      await ctrl.cleanup();
    }
  }

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Step 7 CageController telemetry, atomic control, and cleanup', () => {
  it('validates memory limit bounds strictly (128..4096)', () => {
    expect(validateCageMemoryLimitMb(128)).toBe(128);
    expect(validateCageMemoryLimitMb(512)).toBe(512);
    expect(validateCageMemoryLimitMb(4096)).toBe(4096);

    expect(() => validateCageMemoryLimitMb(127)).toThrow(RangeError);
    expect(() => validateCageMemoryLimitMb(4097)).toThrow(RangeError);
    expect(() => validateCageMemoryLimitMb(512.5)).toThrow(RangeError);
    expect(() => validateCageMemoryLimitMb(Number.NaN)).toThrow(RangeError);
  });

  it('parses incremental NDJSON safely, survives trailing partial/malformed lines, switches chaos atomically, and cleans up idempotently', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashtest-cage-unit-'));
    tempDirs.push(projectDir);

    const controller = await CageController.create({
      rootDir: projectDir,
      memoryLimitMb: 512,
    });
    controllersToCleanup.push(controller);

    expect(existsSync(controller.tempDir)).toBe(true);
    expect(controller.getEnvVars()).toEqual({
      CRASHTEST_CAGE_TELEMETRY_PATH: controller.telemetryPath,
      CRASHTEST_CAGE_CONTROL_PATH: controller.controlPath,
      CRASHTEST_CAGE_ROOT_DIR: projectDir,
    });

    await controller.setChaosMode('status-503');
    expect(JSON.parse(await readFile(controller.controlPath, 'utf8'))).toEqual({
      mode: 'status-503',
    });

    await controller.setChaosMode({ mode: 'delay', delayMs: 4_500 });
    expect(JSON.parse(await readFile(controller.controlPath, 'utf8'))).toEqual({
      mode: 'delay',
      delayMs: 4_500,
    });

    await controller.setChaosMode({ mode: 'passthrough' });
    await expect(controller.setChaosMode({ mode: 'delay', delayMs: -1 })).rejects.toThrow(RangeError);

    const line1 = JSON.stringify({
      type: 'metrics',
      ts: 1_000,
      heapUsedBytes: 50 * 1024 * 1024,
      rssBytes: 90 * 1024 * 1024,
      elp99Ms: 12.5,
      elMaxMs: 18,
    });
    const line2 = JSON.stringify({
      type: 'fs_write',
      ts: 1_100,
      op: 'fs.writeFileSync',
      targetPath: 'uploads/receipt.json',
    });
    const partialLinePrefix = '{"type":"outbound","ts":1200,"method":"GET","host":"api.example.com"';
    const partialLineSuffix = ',"path":"/v1/rates","chaosMode":"passthrough","aborted":false,"durationMs":14,"status":200}\n';

    await appendFile(
      controller.telemetryPath,
      `${line1}\nnot-json-line\n${line2}\n${partialLinePrefix}`,
      'utf8',
    );

    const firstPass = await controller.readTelemetry();
    expect(firstPass).toHaveLength(2);
    expect(controller.getMetrics()).toHaveLength(1);
    expect(controller.getFsWriteViolations()).toHaveLength(1);
    expect(controller.getOutboundEvents()).toHaveLength(0);

    // Finish flushing the previously incomplete trailing line and verify zero data loss.
    await appendFile(controller.telemetryPath, partialLineSuffix, 'utf8');

    expect(controller.getOutboundEvents()).toHaveLength(1);
    expect(controller.getOutboundEvents()[0]).toMatchObject({
      host: 'api.example.com',
      path: '/v1/rates',
      status: 200,
    });

    const summary = controller.getSummary();
    expect(summary).toEqual({
      memoryLimitMb: 512,
      sampleCount: 1,
      peakHeapMb: 50,
      maxEventLoopP99Ms: 12.5,
      fsWriteViolationCount: 1,
      outboundCallCount: 1,
    });

    const tempPath = controller.tempDir;
    await controller.cleanup();
    await controller.cleanup();

    expect(existsSync(tempPath)).toBe(false);
    // Cached telemetry summary and slices remain accessible after cleanup.
    expect(controller.getSummary()).toEqual(summary);
    expect(controller.getFsWriteViolations()).toHaveLength(1);
    expect(controller.getOutboundEvents()).toHaveLength(1);
  });
});

describe('Step 7 Launch Survival Score & Verdict banners', () => {
  it('computes deterministic score tiers (SHIP READY, RISKY, DO NOT SHIP) and clamps at 0', () => {
    const makeResult = (
      id: string,
      passed: boolean,
      severity: CheckResult['severity'],
      skipped?: boolean,
    ): CheckResult => ({
      id,
      passed,
      ...(skipped === true ? { skipped: true } : {}),
      severity,
      summary: `${id} summary`,
      evidence: `${id} evidence`,
      affectedTarget: '/api/example',
      durationMs: 5,
    });

    const shipReady = computeLaunchSurvivalVerdict([
      makeResult('a', true, 'info'),
      makeResult('b', false, 'low'),
      makeResult('c', false, 'critical', true),
    ]);
    expect(shipReady.survivalScore).toBe(98);
    expect(shipReady.verdict).toBe('SHIP READY');
    expect(shipReady.topKillers).toHaveLength(1);

    const risky = computeLaunchSurvivalVerdict([
      makeResult('h1', false, 'high'),
      makeResult('m1', false, 'medium'),
    ]);
    expect(risky.survivalScore).toBe(79);
    expect(risky.verdict).toBe('RISKY');

    const doNotShip = computeLaunchSurvivalVerdict([
      makeResult('c1', false, 'critical'),
      makeResult('c2', false, 'critical'),
      makeResult('h1', false, 'high'),
      makeResult('h2', false, 'high'),
    ]);
    expect(doNotShip.survivalScore).toBe(0);
    expect(doNotShip.verdict).toBe('DO NOT SHIP');
    expect(doNotShip.topKillers.map((k) => k.id)).toEqual(['c1', 'c2', 'h1', 'h2']);
  });

  it('renders Verdict Banner, live Cage telemetry, JSON fields, and Dossier rerun flags cleanly', () => {
    const results: CheckResult[] = [
      {
        id: 'cage/memory-and-event-loop',
        passed: false,
        severity: 'critical',
        summary: 'Sustained memory retention detected',
        evidence: 'TimeToOOM=~45s',
        affectedTarget: '/api/heavy-report',
        durationMs: 120,
      },
      {
        id: 'config/workspace-sanity',
        passed: true,
        severity: 'info',
        summary: 'OK',
        evidence: 'OK',
        durationMs: 2,
      },
    ];

    const cageTelemetry = {
      memoryLimitMb: 512,
      sampleCount: 8,
      peakHeapMb: 142.3,
      maxEventLoopP99Ms: 245.6,
      fsWriteViolationCount: 1,
      outboundCallCount: 4,
    };

    const reportText = formatAuditReport(results, { cageTelemetry });
    expect(reportText).toContain('CRASHTEST LAUNCH-DAY VERDICT:');
    expect(reportText).toContain('Survival Score: 55/100  [DO NOT SHIP]');
    expect(reportText).toContain('Peak Heap 142.3 MB / 512 MB | Max Event-Loop p99 Lag 245.6 ms');
    expect(reportText).toContain('What kills you first in production:');
    expect(reportText).toContain('[CRITICAL] cage/memory-and-event-loop (/api/heavy-report)');

    const audit: AuditRunResult = {
      targetPath: '/tmp/sample-app',
      effectiveUrl: 'http://127.0.0.1:3000',
      discovery: createEmptyDiscovery('/tmp/sample-app'),
      results,
      cageTelemetry,
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 500,
    };

    const jsonParsed: unknown = JSON.parse(formatJsonAuditReport(audit));
    expect(isRecord(jsonParsed)).toBe(true);
    if (isRecord(jsonParsed)) {
      expect(jsonParsed['survivalScore']).toBe(55);
      expect(jsonParsed['verdict']).toBe('DO NOT SHIP');
      expect(jsonParsed['cageTelemetry']).toEqual(cageTelemetry);
    }

    const dossier = formatFixDossier(audit, {
      targetInput: './sample-app',
      noCage: true,
      cageMemoryMb: 256,
    });
    expect(dossier).toContain('- **Survival Score**: 55/100 (DO NOT SHIP)');
    expect(dossier).toContain('Peak Heap 142.3 MB / 512 MB');
    expect(dossier).toContain('--no-cage --cage-memory-mb 256');

    expect(
      formatTargetedRerunCommand({
        targetInput: './sample-app',
        checkId: 'cage/memory-and-event-loop',
        cageMemoryMb: 1024,
      }),
    ).toBe('crashtest run ./sample-app --only cage/memory-and-event-loop --cage-memory-mb 1024');
  });
});

describe('Step 7 Cage Checks unit & resilient verification', () => {
  it('skips cleanly across all 4 cage checks when ctx.cage is undefined (--no-cage)', async () => {
    const ctx: CheckContext = {
      targetPath: VICTIM_APP_DIR,
      localUrl: 'http://127.0.0.1:3000',
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery(VICTIM_APP_DIR),
    };

    for (const check of [
      memoryAndEventLoopCheck,
      readOnlyFilesystemCheck,
      outboundApiChaosCheck,
      nPlusOneWaterfallCheck,
    ]) {
      const result = await check.run(ctx);
      expect(result.passed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.severity).toBe('info');
    }
  });

  it('flags N+1 outbound waterfalls cleanly (high >= 10, medium >= 8, pass below threshold)', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashtest-nplus1-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    const { url } = await startMockHttpServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      const emitCount = pathname === '/api/high-n1' ? 11 : pathname === '/api/med-n1' ? 8 : 2;
      for (let i = 0; i < emitCount; i += 1) {
        await appendFile(
          cage.telemetryPath,
          `${JSON.stringify({
            type: 'outbound',
            ts: Date.now(),
            method: 'GET',
            host: 'api.vendor.invalid',
            path: `/v1/item/${i}`,
            chaosMode: 'passthrough',
            aborted: false,
            durationMs: 5,
            status: 200,
          })}\n`,
          'utf8',
        );
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });

    const highRes = await nPlusOneWaterfallCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/high-n1'],
      discovery: makeApiDiscovery([{ path: '/api/high-n1', methods: ['GET'] }], projectDir),
    });
    expect(highRes.passed).toBe(false);
    expect(highRes.severity).toBe('high');
    expect(highRes.evidence).toContain('/api/high-n1 triggered 11 outbound calls');

    const medRes = await nPlusOneWaterfallCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/med-n1'],
      discovery: makeApiDiscovery([{ path: '/api/med-n1', methods: ['GET'] }], projectDir),
    });
    expect(medRes.passed).toBe(false);
    expect(medRes.severity).toBe('medium');
    expect(medRes.evidence).toContain('/api/med-n1 triggered 8 outbound calls');

    const safeRes = await nPlusOneWaterfallCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/safe'],
      discovery: makeApiDiscovery([{ path: '/api/safe', methods: ['GET'] }], projectDir),
    });
    expect(safeRes.passed).toBe(true);
    expect(safeRes.severity).toBe('info');
  });

  it('passes cage/outbound-api-chaos for a resilient route using AbortSignal.timeout() and graceful 503/429 handling, and resets chaos mode', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashtest-resilient-'));
    tempDirs.push(projectDir);
    const serverScript = join(projectDir, 'resilient-server.mjs');
    await writeFile(
      serverScript,
      [
        "import { createServer } from 'node:http';",
        'const port = Number(process.env.TEST_PORT);',
        'const server = createServer(async (req, res) => {',
        "  if (req.url === '/api/resilient') {",
        '    try {',
        "      const upstream = await fetch('https://pricing.crashtest.invalid/v1/rates', {",
        '        signal: AbortSignal.timeout(400),',
        '      });',
        '      if (!upstream.ok) {',
        '        res.writeHead(503, { "content-type": "application/json" });',
        '        res.end(JSON.stringify({ degraded: true, status: upstream.status }));',
        '        return;',
        '      }',
        '      res.writeHead(200, { "content-type": "application/json" });',
        '      res.end(JSON.stringify({ degraded: false }));',
        '      return;',
        '    } catch {',
        '      res.writeHead(503, { "content-type": "application/json" });',
        '      res.end(JSON.stringify({ degraded: true, reason: "timeout-or-offline" }));',
        '      return;',
        '    }',
        '  }',
        '  res.writeHead(200); res.end("ok");',
        '});',
        'server.listen(port, "127.0.0.1", () => process.stdout.write("READY\\n"));',
        'process.on("SIGTERM", () => server.close(() => process.exit(0)));',
      ].join('\n'),
      'utf8',
    );

    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);
    const port = await findFreePort('127.0.0.1');

    let readyResolved = false;
    const managed = spawnManagedProcess(
      process.execPath,
      ['--import', pathToFileURL(CAGE_AGENT_PATH).href, serverScript],
      {
        cwd: projectDir,
        env: {
          ...process.env,
          TEST_PORT: String(port),
          ...cage.getEnvVars(),
        },
        onStdout: (chunk) => {
          if (chunk.includes('READY')) {
            readyResolved = true;
          }
        },
      },
    );

    try {
      const deadline = performance.now() + 5_000;
      while (!readyResolved && !managed.state.exited && performance.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(readyResolved).toBe(true);

      const res = await outboundApiChaosCheck.run({
        targetPath: projectDir,
        localUrl: `http://127.0.0.1:${port}`,
        cage,
        ignoredRoutes: ['/'],
        discoveredRoutes: ['/api/resilient'],
        discovery: makeApiDiscovery([{ path: '/api/resilient', methods: ['GET'] }], projectDir),
      });

      expect(res.passed).toBe(true);
      expect(res.severity).toBe('info');
      expect(res.evidence).toContain('/api/resilient');

      // Chaos mode must always be reset to passthrough in finally.
      expect(JSON.parse(await readFile(cage.controlPath, 'utf8'))).toEqual({
        mode: 'passthrough',
      });
    } finally {
      await managed.stop();
      await cage.cleanup();
    }

    expect(getActiveManagedProcessCount()).toBe(0);
  }, 20_000);
});

describe('Step 7 Production Cage integration against test-fixtures/victim-app', () => {
  it(
    'catches planted Bugs 13, 14, and 15 inside the 512 MB Production Cage with zero leaked processes or temp dirs',
    async () => {
      const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
      expect(discovery.isNextJs).toBe(true);

      let server: NextJsServerHandle | undefined;
      let cageTempDir: string | undefined;

      try {
        server = await startNextJsServer({
          rootDir: VICTIM_APP_DIR,
          startupTimeoutMs: 30_000,
        });

        expect(server.cage).toBeDefined();
        cageTempDir = server.cage?.tempDir;
        expect(server.cage?.memoryLimitMb).toBe(512);
        if (cageTempDir !== undefined) {
          expect(existsSync(cageTempDir)).toBe(true);
        }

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
          skipBrowser: true,
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        expect(results).toHaveLength(DEFAULT_CHECK_PLUGINS.length);

        // Bug 13: Persistent disk write outside os.tmpdir() and .next/ on POST /api/upload
        const roFs = findResult(results, 'cage/read-only-filesystem');
        expect(roFs.passed).toBe(false);
        expect(roFs.severity).toBe('high');
        expect(roFs.evidence).toContain('uploads/last-upload.json');

        // Bug 14: Unbounded memory retention + event-loop freeze on GET /api/heavy-report
        const memLoop = findResult(results, 'cage/memory-and-event-loop');
        expect(memLoop.passed).toBe(false);
        expect(['critical', 'high']).toContain(memLoop.severity);
        expect(memLoop.evidence).toContain('/api/heavy-report');
        expect(memLoop.summary).toMatch(/retention|event-loop|freeze/i);

        // Bug 15: Unhandled external API outage & missing AbortSignal.timeout() on GET /api/external-pricing
        const outboundChaos = findResult(results, 'cage/outbound-api-chaos');
        expect(outboundChaos.passed).toBe(false);
        expect(outboundChaos.severity).toBe('high');
        expect(outboundChaos.evidence).toContain('/api/external-pricing');
        expect(outboundChaos.evidence).toContain('status-503');
        expect(outboundChaos.evidence).toContain('status-429');
        expect(outboundChaos.evidence).toContain('AbortSignal.timeout()');

        const serializedAll = JSON.stringify(results);
        expect(serializedAll).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

        const resetAfter = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetAfter.status).toBe(200);
      } finally {
        if (server !== undefined) {
          await server.stop();
        }
      }

      expect(getActiveManagedProcessCount()).toBe(0);
      if (cageTempDir !== undefined) {
        expect(existsSync(cageTempDir)).toBe(false);
      }
      if (server?.cage !== undefined) {
        const summary = server.cage.getSummary();
        expect(summary.sampleCount).toBeGreaterThan(0);
        expect(summary.peakHeapMb).toBeGreaterThan(0);
        expect(summary.fsWriteViolationCount).toBeGreaterThan(0);
        expect(summary.outboundCallCount).toBeGreaterThan(0);
      }
    },
    90_000,
  );
});
