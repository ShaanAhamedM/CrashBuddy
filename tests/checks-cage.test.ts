import { constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyzeCageMemoryWave,
  memoryAndEventLoopCheck,
} from '../src/checks/cage/memory-and-event-loop.js';
import { nPlusOneWaterfallCheck, normalizeOutboundPath } from '../src/checks/cage/n-plus-one-waterfall.js';
import { outboundApiChaosCheck } from '../src/checks/cage/outbound-api-chaos.js';
import {
  isAllowedServerlessFsPath,
  readOnlyFilesystemCheck,
} from '../src/checks/cage/read-only-filesystem.js';
import { DEFAULT_CHECK_PLUGINS, registerDefaultChecks } from '../src/checks/index.js';
import { type AuditRunResult } from '../src/core/audit-runner.js';
import { formatFixDossier, formatJsonAuditReport, formatTargetedRerunCommand } from '../src/core/format-dossier.js';
import { formatAuditReport } from '../src/core/format-report.js';
import { CheckRegistry } from '../src/core/registry.js';
import { computeLaunchSurvivalVerdict } from '../src/core/survival-score.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import {
  CageController,
  renameWithTransientRetry,
  validateCageMemoryLimitMb,
} from '../src/harness/cage-controller.js';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { patchReadOnlyFsTraps } from '../src/harness/cage-fs-trap.js';
import {
  createControlStateReader,
  isCageLoopbackHost,
  patchGlobalFetch,
  patchNodeHttpModules,
  type NodeHttpLikeModule,
} from '../src/harness/cage-outbound-trap.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { findFreePort } from '../src/harness/port.js';
import { getActiveManagedProcessCount, spawnManagedProcess } from '../src/harness/process-tree.js';
import type {
  CageFsWriteViolation,
  CageMetricsSample,
  CageOutboundEvent,
  CageTelemetryRecord,
} from '../src/types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { isPlainRecord } from './helpers/json.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const ROOT_DIR = resolve(import.meta.dirname, '..');
const VICTIM_APP_DIR = resolve(ROOT_DIR, 'test-fixtures', 'victim-app');
const CAGE_AGENT_PATH = resolve(ROOT_DIR, 'dist', 'cage-agent.mjs');

const tempDirs: string[] = [];
const controllersToCleanup: CageController[] = [];

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const found = results.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`Missing check result for "${id}"`);
  }
  return found;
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
  await cleanupMockServers();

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
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-cage-unit-'));
    tempDirs.push(projectDir);

    const controller = await CageController.create({
      rootDir: projectDir,
      memoryLimitMb: 512,
    });
    controllersToCleanup.push(controller);

    expect(existsSync(controller.tempDir)).toBe(true);
    expect(controller.getEnvVars()).toEqual({
      CRASHBUDDY_CAGE_TELEMETRY_PATH: controller.telemetryPath,
      CRASHBUDDY_CAGE_CONTROL_PATH: controller.controlPath,
      CRASHBUDDY_CAGE_ROOT_DIR: projectDir,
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

  it('retries control.json rename on transient Windows EPERM/EBUSY/EACCES errors and rethrows with context on exhaustion', async () => {
    const makeErrno = (code: string, message: string): NodeJS.ErrnoException => {
      const err: NodeJS.ErrnoException = new Error(message);
      err.code = code;
      return err;
    };

    // 1. Retries transient EPERM, EBUSY, EACCES and succeeds on attempt 4.
    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'] as const;
    let attempts = 0;
    const sleepCalls: number[] = [];
    await renameWithTransientRetry('/tmp/control.tmp', '/tmp/control.json', {
      maxAttempts: 5,
      baseDelayMs: 5,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
      },
      renameFn: async () => {
        const code = transientCodes[attempts];
        attempts += 1;
        if (code !== undefined) {
          throw makeErrno(code, `transient ${code}`);
        }
      },
    });
    expect(attempts).toBe(4);
    expect(sleepCalls).toEqual([5, 10, 15]);

    // 2. Exhausting maxAttempts rethrows a contextual Error wrapping the last errno error as cause.
    const finalCause = makeErrno('EBUSY', 'resource busy');
    let exhaustedAttempts = 0;
    const exhaustedSleeps: number[] = [];
    let caughtExhausted: unknown;
    try {
      await renameWithTransientRetry('/tmp/a.tmp', '/tmp/control.json', {
        maxAttempts: 5,
        baseDelayMs: 4,
        sleepFn: async (ms) => {
          exhaustedSleeps.push(ms);
        },
        renameFn: async () => {
          exhaustedAttempts += 1;
          throw finalCause;
        },
      });
    } catch (err: unknown) {
      caughtExhausted = err;
    }
    expect(exhaustedAttempts).toBe(5);
    expect(exhaustedSleeps).toEqual([4, 8, 12, 16]);
    expect(caughtExhausted).toBeInstanceOf(Error);
    if (caughtExhausted instanceof Error) {
      expect(caughtExhausted.message).toContain('after 5 attempts');
      expect(caughtExhausted.message).toContain('EBUSY');
      expect(caughtExhausted.message).toContain('/tmp/control.json');
      expect(caughtExhausted.cause).toBe(finalCause);
    }

    // 3. Non-transient errors (e.g., ENOENT) fail immediately on attempt 1 with zero retries.
    const enoent = makeErrno('ENOENT', 'no such file');
    let nonTransientAttempts = 0;
    const nonTransientSleeps: number[] = [];
    await expect(
      renameWithTransientRetry('/tmp/missing.tmp', '/tmp/control.json', {
        maxAttempts: 5,
        baseDelayMs: 5,
        sleepFn: async (ms) => {
          nonTransientSleeps.push(ms);
        },
        renameFn: async () => {
          nonTransientAttempts += 1;
          throw enoent;
        },
      }),
    ).rejects.toBe(enoent);
    expect(nonTransientAttempts).toBe(1);
    expect(nonTransientSleeps).toEqual([]);

    // 4. Rejects invalid retry configuration upfront.
    await expect(
      renameWithTransientRetry('/tmp/a', '/tmp/b', { maxAttempts: 0 }),
    ).rejects.toThrow(RangeError);
    await expect(
      renameWithTransientRetry('/tmp/a', '/tmp/b', { baseDelayMs: -1 }),
    ).rejects.toThrow(RangeError);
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
    expect(reportText).toContain('CRASHBUDDY LAUNCH-DAY VERDICT:');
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
    expect(isPlainRecord(jsonParsed)).toBe(true);
    if (isPlainRecord(jsonParsed)) {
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
    ).toBe('crashbuddy run ./sample-app --only cage/memory-and-event-loop --force-build --cage-memory-mb 1024');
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
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-nplus1-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    const { url } = await startMockServer(async (req, res) => {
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
    expect(highRes.evidence).toContain('/api/high-n1 repeated the same outbound call 11 times (GET api.vendor.invalid/v1/item/:id (x11))');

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
    expect(medRes.evidence).toContain('/api/med-n1 repeated the same outbound call 8 times');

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

  it('does not call many DIFFERENT outbound calls an N+1; only repeats of the same call count', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-nplus1-distinct-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    const distinctPaths = [
      'users', 'orders', 'products', 'prices', 'stock', 'reviews',
      'shipping', 'taxes', 'coupons', 'banners', 'menus', 'settings',
    ];
    const { url } = await startMockServer(async (_req, res) => {
      for (const name of distinctPaths) {
        await appendFile(
          cage.telemetryPath,
          `${JSON.stringify({
            type: 'outbound',
            ts: Date.now(),
            method: 'GET',
            host: 'api.vendor.invalid',
            path: `/v1/${name}`,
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

    const result = await nPlusOneWaterfallCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/dashboard'],
      discovery: makeApiDiscovery([{ path: '/api/dashboard', methods: ['GET'] }], projectDir),
    });
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
    expect(result.summary).toContain('max 1 repeat(s) of the same call per request');

    expect(normalizeOutboundPath('/v1/item/42')).toBe('/v1/item/:id');
    expect(normalizeOutboundPath('/v1/item/3f2504e0-4f89-41d3-9a0c-0305e82c3301/lines')).toBe('/v1/item/:id/lines');
    expect(normalizeOutboundPath('/v1/users/abcdef0123456789')).toBe('/v1/users/:id');
    expect(normalizeOutboundPath('/v1/users/me')).toBe('/v1/users/me');
  });

  it('passes cage/outbound-api-chaos for a resilient route using AbortSignal.timeout() and graceful 503/429 handling, and resets chaos mode', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-resilient-'));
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
        "      const upstream = await fetch('https://pricing.crashbuddy.invalid/v1/rates', {",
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

describe('Step 7 hostile-review regression tests (FS symlinks, outbound traps, GC sawtooth, N+1 noise, crash safety)', () => {
  it('permits /tmp, canonical os.tmpdir(), and .next/cache while catching copyFile/rename traps and resisting re-entrancy', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-fstrap-'));
    tempDirs.push(projectDir);
    await mkdir(join(projectDir, '.next', 'cache'), { recursive: true });

    const violations: CageFsWriteViolation[] = [];
    const fakeFsMod: Record<string, unknown> = {
      writeFileSync: () => undefined,
      copyFileSync: () => undefined,
      renameSync: () => undefined,
      openSync: () => 3,
      mkdirSync: () => undefined,
    };
    const fakeFsPromisesMod: Record<string, unknown> = {
      writeFile: async () => undefined,
      copyFile: async () => undefined,
      rename: async () => undefined,
      open: async () => undefined,
    };

    patchReadOnlyFsTraps(
      { fsMod: fakeFsMod, fsPromisesMod: fakeFsPromisesMod },
      {
        rootDir: projectDir,
        telemetryPath: join(tmpdir(), 'cage-telemetry-fake.ndjson'),
        realpathSyncFn: realpathSync,
        constants: fsConstants,
        emitViolation: (v) => {
          violations.push(v);
          // Re-entering wrapped writeFileSync from emitter must never infinite-loop.
          const wf = fakeFsMod['writeFileSync'];
          if (typeof wf === 'function') {
            wf(join(projectDir, 'reentrant-ignored.txt'));
          }
        },
      },
    );

    const writeSync = fakeFsMod['writeFileSync'];
    const copySync = fakeFsMod['copyFileSync'];
    const renameSync = fakeFsMod['renameSync'];
    expect(typeof writeSync).toBe('function');
    expect(typeof copySync).toBe('function');
    expect(typeof renameSync).toBe('function');

    if (
      typeof writeSync === 'function' &&
      typeof copySync === 'function' &&
      typeof renameSync === 'function'
    ) {
      // Allowed paths: .next/cache, canonical os.tmpdir(), and POSIX /tmp (including /private/tmp on macOS).
      writeSync(join(projectDir, '.next', 'cache', 'fetch-cache.json'));
      writeSync(join(realpathSync(tmpdir()), 'scratch-allowed.json'));
      if (process.platform !== 'win32') {
        writeSync('/tmp/serverless-scratch.json');
        writeSync(join(realpathSync('/tmp'), 'serverless-canonical.json'));
      }
      expect(violations).toHaveLength(0);

      // Forbidden writes inside projectDir (even though projectDir itself lives inside os.tmpdir()!).
      writeSync(join(projectDir, 'uploads', 'direct.json'));
      copySync(join(realpathSync(tmpdir()), 'src.bin'), join(projectDir, 'public', 'copied.bin'));
      renameSync(join(realpathSync(tmpdir()), 'src.bin'), join(projectDir, 'uploads', 'moved.bin'));
    }

    expect(violations.map((v) => `${v.op}:${v.targetPath}`)).toEqual([
      'fs.writeFileSync:uploads/direct.json',
      'fs.copyFileSync:public/copied.bin',
      'fs.renameSync:uploads/moved.bin',
    ]);

    // Host-side isAllowedServerlessFsPath must agree across symlinks & POSIX /tmp.
    expect(isAllowedServerlessFsPath('.next/cache/img.webp', projectDir)).toBe(true);
    expect(isAllowedServerlessFsPath(join(realpathSync(tmpdir()), 'ok.tmp'), projectDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect(isAllowedServerlessFsPath('/tmp/ok.tmp', projectDir)).toBe(true);
      expect(isAllowedServerlessFsPath(join(realpathSync('/tmp'), 'ok.tmp'), projectDir)).toBe(true);
    }
    expect(isAllowedServerlessFsPath('uploads/bad.json', projectDir)).toBe(false);
    expect(isAllowedServerlessFsPath(join(projectDir, 'uploads/bad.json'), projectDir)).toBe(false);
  });

  it('also traps deletes, truncation and rename sources, and ignores letter case only on Windows and macOS', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-fstrap-del-'));
    tempDirs.push(projectDir);

    // Pretend nothing exists on disk so the host file system's own case rules cannot influence the result.
    const noRealpath = ((): string => {
      throw Object.assign(new Error('not found'), { code: 'ENOENT' });
    }) as unknown as typeof realpathSync;

    const install = (platform: NodeJS.Platform) => {
      const violations: CageFsWriteViolation[] = [];
      const fsMod: Record<string, unknown> = {
        unlinkSync: () => undefined,
        rmSync: () => undefined,
        rmdirSync: () => undefined,
        truncateSync: () => undefined,
        renameSync: () => undefined,
        writeFileSync: () => undefined,
      };
      const fsPromisesMod: Record<string, unknown> = {
        rm: async () => undefined,
        unlink: async () => undefined,
        truncate: async () => undefined,
        rename: async () => undefined,
      };
      patchReadOnlyFsTraps(
        { fsMod, fsPromisesMod },
        {
          rootDir: projectDir,
          telemetryPath: join(tmpdir(), 'cage-telemetry-del.ndjson'),
          realpathSyncFn: noRealpath,
          constants: fsConstants,
          emitViolation: (v) => {
            violations.push(v);
          },
          platform,
        },
      );
      const call = async (mod: Record<string, unknown>, name: string, ...args: unknown[]): Promise<void> => {
        const fn = mod[name];
        if (typeof fn !== 'function') {
          throw new Error(`Missing trapped function ${name}`);
        }
        await fn(...args);
      };
      return { fsMod, fsPromisesMod, violations, call };
    };

    // 1. Deleting, shrinking and renaming project files all count, in sync and promise APIs.
    const linux = install('linux');
    await linux.call(linux.fsMod, 'unlinkSync', join(projectDir, 'data', 'a.json'));
    await linux.call(linux.fsMod, 'rmSync', join(projectDir, 'data'), { recursive: true });
    await linux.call(linux.fsMod, 'rmdirSync', join(projectDir, 'empty'));
    await linux.call(linux.fsMod, 'truncateSync', join(projectDir, 'log.txt'), 0);
    await linux.call(linux.fsMod, 'renameSync', join(projectDir, 'old.txt'), join(tmpdir(), 'moved-out.txt'));
    await linux.call(linux.fsPromisesMod, 'rm', join(projectDir, 'cache.bin'));
    await linux.call(linux.fsPromisesMod, 'unlink', join(projectDir, 'x.bin'));
    expect(linux.violations.map((v) => `${v.op}:${v.targetPath}`)).toEqual([
      'fs.unlinkSync:data/a.json',
      'fs.rmSync:data',
      'fs.rmdirSync:empty',
      'fs.truncateSync:log.txt',
      'fs.renameSync:old.txt',
      'fsPromises.rm:cache.bin',
      'fsPromises.unlink:x.bin',
    ]);

    // 2. Deleting inside .next or the temp folder stays allowed.
    const allowed = install('linux');
    await allowed.call(allowed.fsMod, 'rmSync', join(projectDir, '.next', 'cache', 'old'), { recursive: true });
    await allowed.call(allowed.fsMod, 'unlinkSync', join(tmpdir(), 'scratch.tmp'));
    expect(allowed.violations).toEqual([]);

    // 3. Letter case: `.NEXT` is a different folder on Linux (flagged) but the same folder on Windows and macOS.
    const upperDotNext = join(projectDir, '.NEXT', 'cache', 'x.json');
    for (const platform of ['linux', 'win32', 'darwin'] as const) {
      const trap = install(platform);
      await trap.call(trap.fsMod, 'writeFileSync', upperDotNext);
      expect(trap.violations.length, `platform ${platform}`).toBe(platform === 'linux' ? 1 : 0);
    }
  });

  it('handles loopback exclusions, AbortSignal.timeout in fetch & http.request delay mode, synthetic ClientRequest APIs, and scrubs query/fragment/userinfo', async () => {
    // 1. Loopback coverage
    expect(isCageLoopbackHost('localhost')).toBe(true);
    expect(isCageLoopbackHost('app.localhost')).toBe(true);
    expect(isCageLoopbackHost('127.0.0.1:3000')).toBe(true);
    expect(isCageLoopbackHost('127.0.0.2')).toBe(true);
    expect(isCageLoopbackHost('[::1]:3000')).toBe(true);
    expect(isCageLoopbackHost('[::ffff:127.0.0.1]')).toBe(true);
    expect(isCageLoopbackHost('0.0.0.0:3000')).toBe(true);
    expect(isCageLoopbackHost('localhost.evil.com')).toBe(false);
    expect(isCageLoopbackHost('api.stripe.com')).toBe(false);
    expect(isCageLoopbackHost('169.254.169.254')).toBe(false);

    // 2. Rapid back-to-back control state updates (same millisecond) must never read stale state.
    const tmpDir = await mkdtemp(join(tmpdir(), 'crashbuddy-ctl-'));
    tempDirs.push(tmpDir);
    const controller = await CageController.create({ rootDir: tmpDir, memoryLimitMb: 512 });
    controllersToCleanup.push(controller);
    const reader = createControlStateReader(controller.controlPath, statSync, readFileSync);

    expect(reader().mode).toBe('passthrough');
    await controller.setChaosMode('status-503');
    expect(reader().mode).toBe('status-503');
    await controller.setChaosMode('status-429');
    expect(reader().mode).toBe('status-429');
    await controller.setChaosMode({ mode: 'delay', delayMs: 2500 });
    expect(reader()).toEqual({ mode: 'delay', delayMs: 2500 });

    // 3. Patch fetch on isolated raw stub: verify AbortSignal.timeout aborts delay fast with TimeoutError
    // and strips query strings, fragments, and userinfo from telemetry.
    const origFetch = globalThis.fetch;
    const emitted: CageTelemetryRecord[] = [];
    let currentState: { readonly mode: 'passthrough' | 'delay' | 'status-503' | 'status-429'; readonly delayMs?: number } =
      { mode: 'delay', delayMs: 4_500 };

    const dummyRawFetch: typeof globalThis.fetch = async () => new Response('ok', { status: 200 });
    try {
      patchGlobalFetch(
        dummyRawFetch,
        () => currentState,
        (rec) => {
          emitted.push(rec);
        },
      );

      const start = performance.now();
      let timeoutErr: unknown;
      try {
        await globalThis.fetch(
          'https://user:secret_pass_999@api.vendor.invalid/v1/rates?api_key=qp_secret_888#frag_secret_777',
          { signal: AbortSignal.timeout(90) },
        );
      } catch (err: unknown) {
        timeoutErr = err;
      }
      const elapsed = performance.now() - start;
      expect(elapsed).toBeLessThan(1_000);
      expect(timeoutErr).toBeInstanceOf(Error);
      if (timeoutErr instanceof Error) {
        expect(timeoutErr.name).toBe('TimeoutError');
      }

      const fetchEv = emitted[emitted.length - 1];
      expect(fetchEv?.type).toBe('outbound');
      if (fetchEv?.type === 'outbound') {
        expect(fetchEv.aborted).toBe(true);
        expect(fetchEv.host).toBe('api.vendor.invalid');
        expect(fetchEv.path).toBe('/v1/rates');
      }
      expect(JSON.stringify(emitted)).not.toContain('secret_pass_999');
      expect(JSON.stringify(emitted)).not.toContain('qp_secret_888');
      expect(JSON.stringify(emitted)).not.toContain('frag_secret_777');
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4. Patch isolated http/https module objects: verify status-503 synthetic ClientRequest APIs,
    // loopback passthrough, and delay mode aborting BEFORE opening a socket to an offline host.
    const fakeHttpMod: NodeHttpLikeModule = { request: httpRequest, get: httpRequest };
    const fakeHttpsMod: NodeHttpLikeModule = { request: httpsRequest, get: httpsRequest };
    const httpEvents: CageOutboundEvent[] = [];

    patchNodeHttpModules({
      httpMod: fakeHttpMod,
      httpsMod: fakeHttpsMod,
      rawHttpRequest: httpRequest,
      rawHttpsRequest: httpsRequest,
      readControlState: () => currentState,
      emitTelemetry: (rec) => {
        if (rec.type === 'outbound') {
          httpEvents.push(rec);
        }
      },
    });

    // Loopback http.get must bypass interception completely.
    const { url: loopbackUrl } = await startMockServer((_req, res) => {
      res.writeHead(200);
      res.end('local-ok');
    });
    currentState = { mode: 'status-503' };
    const loopbackStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
      const r = fakeHttpMod.get(loopbackUrl, (res: IncomingMessage) => {
        res.resume();
        resolveStatus(res.statusCode ?? 0);
      });
      r.once('error', rejectStatus);
    });
    expect(loopbackStatus).toBe(200);
    expect(httpEvents).toHaveLength(0);

    // External https.request under status-503 returns rich IncomingMessage & scrubs fragment/query/userinfo.
    const synthResult = await new Promise<{
      readonly status: number;
      readonly rawHeaders: readonly string[];
      readonly socketNonNull: boolean;
    }>((resolveSynth, rejectSynth) => {
      let socketNonNull = false;
      const req = fakeHttpsMod.request(
        'https://alice:http_pw_999@sdk.vendor.invalid/v2/charge?key=http_qp_888#http_frag_777',
        { method: 'POST' },
        (res: IncomingMessage) => {
          res.resume();
          resolveSynth({
            status: res.statusCode ?? 0,
            rawHeaders: res.rawHeaders,
            socketNonNull,
          });
        },
      );
      req.on('socket', (sock: unknown) => {
        socketNonNull = sock !== null && sock !== undefined;
      });
      req.setHeader('x-test', '1');
      expect(req.hasHeader('X-Test')).toBe(true);
      expect(req.getHeaderNames()).toContain('x-test');
      req.flushHeaders();
      req.once('error', rejectSynth);
      req.end('{}');
    });
    expect(synthResult.status).toBe(503);
    expect(synthResult.rawHeaders.length).toBeGreaterThanOrEqual(2);
    expect(synthResult.socketNonNull).toBe(true);
    expect(httpEvents).toHaveLength(1);
    expect(httpEvents[0]?.host).toBe('sdk.vendor.invalid');
    expect(httpEvents[0]?.path).toBe('/v2/charge');
    expect(JSON.stringify(httpEvents)).not.toContain('http_pw_999');
    expect(JSON.stringify(httpEvents)).not.toContain('http_qp_888');
    expect(JSON.stringify(httpEvents)).not.toContain('http_frag_777');

    // External https.get under delay mode with req.setTimeout(80) must fire timeout & cancel 4.5s delay fast!
    currentState = { mode: 'delay', delayMs: 4_500 };
    const delayStart = performance.now();
    const timedOutCleanly = await new Promise<boolean>((resolveTimeout) => {
      const req = fakeHttpsMod.get('https://offline.vendor.invalid/slow');
      req.setTimeout(80, () => {
        req.destroy(new Error('client timeout'));
        resolveTimeout(true);
      });
      req.on('error', () => {
        // Expected after req.destroy(err)
      });
    });
    expect(timedOutCleanly).toBe(true);
    expect(performance.now() - delayStart).toBeLessThan(1_000);
    expect(httpEvents[httpEvents.length - 1]?.aborted).toBe(true);
  });

  it('forwards delayed http.request setTimeout() after realReq exists, subtracts delay window from timeout budget, and honors setTimeout(0)', async () => {
    let resolveServerSawAfterReal: (() => void) | undefined;
    const serverSawAfterReal = new Promise<void>((resolveReady) => {
      resolveServerSawAfterReal = resolveReady;
    });

    const { url: mockUpstreamUrl } = await startMockServer((req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/after-real') {
        resolveServerSawAfterReal?.();
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('too-late');
          }
        }, 2_000);
        timer.unref();
        req.once('close', () => clearTimeout(timer));
        return;
      }
      if (pathname === '/budget') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('delayed-ok');
          }
        }, 300);
        timer.unref();
        req.once('close', () => clearTimeout(timer));
        return;
      }
      if (pathname === '/disable-timeout') {
        const timer = setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('disabled-ok');
          }
        }, 180);
        timer.unref();
        req.once('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const mockOrigin = new URL(mockUpstreamUrl);
    // Redirect external test URL to local mock server inside rawHttpRequest so real ClientRequest
    // sockets are exercised completely offline while still passing the non-loopback trap check.
    const redirectedRawHttpRequest = ((...args: unknown[]) => {
      const rewritten = [...args];
      if (typeof rewritten[0] === 'string') {
        const parsed = new URL(rewritten[0]);
        parsed.protocol = mockOrigin.protocol;
        parsed.hostname = mockOrigin.hostname;
        parsed.port = mockOrigin.port;
        rewritten[0] = parsed.toString();
      }
      return Reflect.apply(httpRequest, undefined, rewritten);
    }) as typeof httpRequest;

    let currentState: { readonly mode: 'passthrough' | 'delay' | 'status-503' | 'status-429'; readonly delayMs?: number } =
      { mode: 'delay', delayMs: 30 };

    const fakeHttpMod: NodeHttpLikeModule = {
      request: redirectedRawHttpRequest,
      get: redirectedRawHttpRequest,
    };
    const fakeHttpsMod: NodeHttpLikeModule = { request: httpsRequest, get: httpsRequest };

    patchNodeHttpModules({
      httpMod: fakeHttpMod,
      httpsMod: fakeHttpsMod,
      rawHttpRequest: redirectedRawHttpRequest,
      rawHttpsRequest: httpsRequest,
      readControlState: () => currentState,
      emitTelemetry: () => undefined,
    });

    // 1. Calling req.setTimeout(msecs, cb) AFTER realReq already exists must forward 'timeout' to cb.
    const lateTimeoutFired = await new Promise<boolean>((resolveCase, rejectCase) => {
      const guard = setTimeout(() => rejectCase(new Error('Post-realReq setTimeout cb never fired')), 1_200);
      guard.unref();

      const req = fakeHttpMod.get('http://slow.vendor.invalid/after-real');
      req.on('error', () => {
        // Expected after req.destroy() inside timeout callback.
      });
      req.once('response', () => {
        clearTimeout(guard);
        resolveCase(false);
      });

      void serverSawAfterReal.then(() => {
        req.setTimeout(80, () => {
          clearTimeout(guard);
          req.destroy(new Error('late client timeout'));
          resolveCase(true);
        });
      });
    });
    expect(lateTimeoutFired).toBe(true);

    // 2. Configured timeout must subtract time spent sleeping in the delay window:
    //    delay=250ms + server=300ms = 550ms > timeout=350ms (and < re-armed 250+350=600ms) ->
    //    must time out around ~350ms before the server replies.
    currentState = { mode: 'delay', delayMs: 250 };
    const budgetStart = performance.now();
    const budgetOutcome = await new Promise<'timeout' | 'response'>((resolveCase, rejectCase) => {
      const guard = setTimeout(() => rejectCase(new Error('Budget timeout case stalled')), 1_500);
      guard.unref();

      const req = fakeHttpMod.get('http://slow.vendor.invalid/budget', { timeout: 350 });
      req.once('timeout', () => {
        clearTimeout(guard);
        req.destroy(new Error('budget timeout'));
        resolveCase('timeout');
      });
      req.once('response', (res: IncomingMessage) => {
        res.resume();
        clearTimeout(guard);
        resolveCase('response');
      });
      req.on('error', () => {
        // Expected after req.destroy()
      });
    });
    const budgetElapsedMs = performance.now() - budgetStart;
    expect(budgetOutcome).toBe('timeout');
    expect(budgetElapsedMs).toBeLessThan(500);

    // 3. Calling req.setTimeout(0) during the delay clears initial options.timeout cleanly.
    currentState = { mode: 'delay', delayMs: 40 };
    const disabledOutcome = await new Promise<'timeout' | number>((resolveCase, rejectCase) => {
      const guard = setTimeout(() => rejectCase(new Error('Disabled timeout case stalled')), 1_500);
      guard.unref();

      const req = fakeHttpMod.get('http://slow.vendor.invalid/disable-timeout', { timeout: 70 });
      req.setTimeout(0);
      req.once('timeout', () => {
        clearTimeout(guard);
        req.destroy();
        resolveCase('timeout');
      });
      req.once('response', (res: IncomingMessage) => {
        res.resume();
        clearTimeout(guard);
        resolveCase(res.statusCode ?? 0);
      });
      req.once('error', (err) => {
        clearTimeout(guard);
        rejectCase(err);
      });
    });
    expect(disabledOutcome).toBe(200);
  });

  it('catches new server crash logs in outboundApiChaosCheck even when ServerLogSpy ring buffer is already wrapped', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-wrap-chaos-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    // Pre-fill a tiny 4-line ring buffer past capacity with prior crash lines so length stays saturated at 4.
    const wrappedLogs = new ServerLogSpy(4);
    for (let i = 0; i < 6; i += 1) {
      wrappedLogs.push('stderr', `TypeError: pre-existing crash ${i}\n`);
    }
    expect(wrappedLogs.getCrashIndicators()).toHaveLength(4);

    const { url } = await startMockServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/wrapped-crash') {
        const mode = cage.getCurrentChaosMode();
        if (mode === 'passthrough') {
          await appendFile(
            cage.telemetryPath,
            `${JSON.stringify({
              type: 'outbound',
              ts: Date.now(),
              method: 'GET',
              host: 'api.vendor.invalid',
              path: '/v1/data',
              chaosMode: 'passthrough',
              aborted: false,
              durationMs: 5,
              status: 200,
            })}\n`,
            'utf8',
          );
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (mode === 'status-503') {
          // Controlled HTTP 503 with clean JSON body, but emits a new crash line into the saturated ring buffer.
          wrappedLogs.push('stderr', 'uncaughtException: crashed handling upstream 503\n');
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end('{"degraded":true}');
          return;
        }
        if (mode === 'delay') {
          await appendFile(
            cage.telemetryPath,
            `${JSON.stringify({
              type: 'outbound',
              ts: Date.now(),
              method: 'GET',
              host: 'api.vendor.invalid',
              path: '/v1/data',
              chaosMode: 'delay',
              aborted: true,
              durationMs: 50,
              status: null,
            })}\n`,
            'utf8',
          );
        }
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end('{"degraded":true}');
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const result = await outboundApiChaosCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      serverLogs: wrappedLogs,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/wrapped-crash'],
      discovery: makeApiDiscovery([{ path: '/api/wrapped-crash', methods: ['GET'] }], projectDir),
    });

    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('status-503');
    expect(result.evidence).toContain('1 server crash log(s)');
  });

  it('does not call a handled, logged upstream error a crash in outboundApiChaosCheck', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-handled-chaos-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    const logs = new ServerLogSpy();

    const { url } = await startMockServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname !== '/api/handled') {
        res.writeHead(200);
        res.end('ok');
        return;
      }
      const mode = cage.getCurrentChaosMode();
      await appendFile(
        cage.telemetryPath,
        `${JSON.stringify({
          type: 'outbound',
          ts: Date.now(),
          method: 'GET',
          host: 'api.vendor.invalid',
          path: '/v1/data',
          chaosMode: mode,
          aborted: mode === 'delay',
          durationMs: 5,
          status: mode === 'passthrough' ? 200 : null,
        })}\n`,
        'utf8',
      );
      if (mode !== 'passthrough') {
        // The app copes: it logs the failure like any well-behaved service and serves a graceful fallback.
        logs.push('stderr', 'Error: upstream vendor API unavailable, serving cached data\n');
        logs.push('stderr', '    at fetchVendor (/app/lib/vendor.ts:20:11)\n');
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true,"cached":true}');
    });

    const result = await outboundApiChaosCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      serverLogs: logs,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/handled'],
      discovery: makeApiDiscovery([{ path: '/api/handled', methods: ['GET'] }], projectDir),
    });

    expect(logs.getCrashIndicators().length).toBeGreaterThan(0);
    expect(result.evidence ?? '').not.toContain('server crash log');
    expect(result.passed).toBe(true);
  });

  it('prevents GC sawtooth false positives, ignores N+1 background noise, and resets chaos mode after crashing checks', async () => {
    const mb = (n: number): number => n * 1024 * 1024;
    const sample = (ts: number, heapMb: number, elp99Ms = 8): CageMetricsSample => ({
      type: 'metrics',
      ts,
      heapUsedBytes: mb(heapMb),
      rssBytes: mb(heapMb + 30),
      elp99Ms,
      elMaxMs: elp99Ms + 4,
    });

    // 1. Normal V8 GC sawtooth: peaks +40 MB during spike, GC reclaims 65% during cooldown -> NOT a leak.
    const sawtoothAnalysis = analyzeCageMemoryWave({
      samples: [
        sample(1_000, 80),
        sample(2_000, 105),
        sample(3_000, 120),
        sample(4_000, 118),
        sample(5_000, 94),
        sample(6_000, 96),
      ],
      warmupEndTs: 1_000,
      spikeStartTs: 1_500,
      spikeEndTs: 4_500,
      memoryLimitMb: 512,
    });
    expect(sawtoothAnalysis?.sustainedLeak).toBe(false);
    expect(sawtoothAnalysis?.postCooldownHeapMb).toBe(94);

    // 2. One-time cold-start cache fill plateau (no upward floor rise across second half) -> NOT a leak.
    const plateauAnalysis = analyzeCageMemoryWave({
      samples: [
        sample(1_000, 80),
        sample(2_000, 98),
        sample(3_000, 98),
        sample(4_000, 98),
        sample(5_000, 98),
        sample(6_000, 98),
      ],
      warmupEndTs: 1_000,
      spikeStartTs: 1_500,
      spikeEndTs: 4_500,
      memoryLimitMb: 512,
    });
    expect(plateauAnalysis?.sustainedLeak).toBe(false);

    // 3. Genuine sustained memory leak: monotonic rise + high retention after cooldown -> CRITICAL leak!
    const realLeakAnalysis = analyzeCageMemoryWave({
      samples: [
        sample(1_000, 80),
        sample(2_000, 98),
        sample(3_000, 118),
        sample(4_000, 140),
        sample(5_000, 138),
        sample(6_000, 139),
      ],
      warmupEndTs: 1_000,
      spikeStartTs: 1_500,
      spikeEndTs: 4_500,
      memoryLimitMb: 512,
    });
    expect(realLeakAnalysis?.sustainedLeak).toBe(true);

    // 4. N+1 check ignores stale `delay` stragglers and one-time cold-start bursts (confirmed on 2nd probe).
    const projectDir = await mkdtemp(join(tmpdir(), 'crashbuddy-n1-noise-'));
    tempDirs.push(projectDir);
    const cage = await CageController.create({ rootDir: projectDir, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    let coldStartHits = 0;
    const { url } = await startMockServer(async (req, res) => {
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/cold-start') {
        coldStartHits += 1;
        // First request simulates 10 cold-start cache fills + 5 stale `delay` stragglers; second request does 1 call.
        const count = coldStartHits === 1 ? 10 : 1;
        for (let i = 0; i < count; i += 1) {
          await appendFile(
            cage.telemetryPath,
            `${JSON.stringify({
              type: 'outbound',
              ts: Date.now(),
              method: 'GET',
              host: 'api.vendor.invalid',
              path: `/v1/cold/${i}`,
              chaosMode: 'passthrough',
              aborted: false,
              durationMs: 3,
              status: 200,
            })}\n`,
            'utf8',
          );
        }
        // Stale delay straggler must be ignored completely by N+1 check.
        await appendFile(
          cage.telemetryPath,
          `${JSON.stringify({
            type: 'outbound',
            ts: Date.now(),
            method: 'GET',
            host: 'api.vendor.invalid',
            path: '/v1/stale',
            chaosMode: 'delay',
            aborted: false,
            durationMs: 4500,
            status: 200,
          })}\n`,
          'utf8',
        );
      }
      res.writeHead(200);
      res.end('{"ok":true}');
    });

    const coldRes = await nPlusOneWaterfallCheck.run({
      targetPath: projectDir,
      localUrl: url,
      cage,
      ignoredRoutes: ['/'],
      discoveredRoutes: ['/api/cold-start'],
      discovery: makeApiDiscovery([{ path: '/api/cold-start', methods: ['GET'] }], projectDir),
    });
    expect(coldRes.passed).toBe(true);
    expect(coldStartHits).toBe(2);

    // 5. CheckRegistry MUST reset chaos mode to passthrough even when a check crashes mid-chaos!
    const crashingChaosPlugin: CheckPlugin = {
      id: 'cage/crashing-chaos',
      name: 'Crashing Chaos Plugin',
      category: 'cage',
      requiresServer: true,
      async run(ctx: CheckContext): Promise<CheckResult> {
        await ctx.cage?.setChaosMode({ mode: 'delay', delayMs: 4_500 });
        throw new Error('simulated crash while chaos mode is delay');
      },
    };
    const reg = new CheckRegistry();
    reg.register(crashingChaosPlugin);
    const crashResults = await reg.runAll({
      targetPath: projectDir,
      localUrl: url,
      cage,
      discoveredRoutes: [],
      discovery: createEmptyDiscovery(projectDir),
    });
    expect(crashResults[0]?.passed).toBe(false);
    expect(cage.getCurrentChaosMode()).toBe('passthrough');
    expect(JSON.parse(await readFile(cage.controlPath, 'utf8'))).toEqual({
      mode: 'passthrough',
    });

    // 6. CageController chunked telemetry reader handles > 256 KB bursts and monotonic cursors cleanly.
    const startCursor = cage.getOutboundCursor();
    const bigPayloadLines: string[] = [];
    for (let i = 0; i < 2_500; i += 1) {
      bigPayloadLines.push(
        JSON.stringify({
          type: 'outbound',
          ts: Date.now(),
          method: 'GET',
          host: 'bulk.vendor.invalid',
          path: `/chunk/item/${'x'.repeat(80)}/${i}`,
          chaosMode: 'passthrough',
          aborted: false,
          durationMs: 1,
          status: 200,
        }),
      );
    }
    await appendFile(cage.telemetryPath, `${bigPayloadLines.join('\n')}\n`, 'utf8');
    expect(cage.getOutboundEventsSince(startCursor)).toHaveLength(2_500);

    // 7. Aborted AbortSignal in memoryAndEventLoopCheck / outboundApiChaosCheck rethrows cleanly.
    const aborted = new AbortController();
    aborted.abort(new Error('client cancelled check'));
    await expect(
      outboundApiChaosCheck.run({
        targetPath: projectDir,
        localUrl: url,
        cage,
        signal: aborted.signal,
        ignoredRoutes: ['/'],
        discoveredRoutes: ['/api/cold-start'],
        discovery: makeApiDiscovery([{ path: '/api/cold-start', methods: ['GET'] }], projectDir),
      }),
    ).rejects.toThrow(/aborted/i);
    await expect(
      memoryAndEventLoopCheck.run({
        targetPath: projectDir,
        localUrl: url,
        cage,
        signal: aborted.signal,
        ignoredRoutes: ['/'],
        discoveredRoutes: ['/api/cold-start'],
        discovery: makeApiDiscovery([{ path: '/api/cold-start', methods: ['GET'] }], projectDir),
      }),
    ).rejects.toThrow(/aborted/i);
  });

  it('attaches cage-agent cleanly from paths with spaces and skips duplicate metrics inside worker_threads', async () => {
    const spacedBase = await mkdtemp(join(tmpdir(), 'crashbuddy spaced cage '));
    tempDirs.push(spacedBase);
    const workerTestScript = join(spacedBase, 'worker-host.mjs');
    await writeFile(
      workerTestScript,
      [
        "import { Worker } from 'node:worker_threads';",
        'const worker = new Worker("setTimeout(() => {}, 50);", { eval: true });',
        'worker.on("exit", () => {',
        '  setTimeout(() => process.exit(0), 650);',
        '});',
      ].join('\n'),
      'utf8',
    );

    const cage = await CageController.create({ rootDir: spacedBase, memoryLimitMb: 512 });
    controllersToCleanup.push(cage);

    const managed = spawnManagedProcess(
      process.execPath,
      ['--import', pathToFileURL(CAGE_AGENT_PATH).href, workerTestScript],
      {
        cwd: spacedBase,
        env: {
          ...process.env,
          ...cage.getEnvVars(),
        },
      },
    );

    const exitState = await managed.closePromise;
    await managed.stop();
    expect(exitState.code).toBe(0);

    const metrics = cage.getMetrics();
    // Over ~700ms with 500ms interval on main thread only, expect 1-3 samples (not doubled by worker thread).
    expect(metrics.length).toBeGreaterThanOrEqual(1);
    expect(metrics.length).toBeLessThanOrEqual(3);

    await cage.cleanup();
    expect(existsSync(cage.tempDir)).toBe(false);
    expect(getActiveManagedProcessCount()).toBe(0);
  }, 15_000);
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

        // The file-based rule checks only apply when discovery lists the project files, which the
        // Next.js-only discovery used here does not. Every check that applies must have run.
        expect(results).toHaveLength(
          DEFAULT_CHECK_PLUGINS.filter((plugin) => plugin.appliesTo?.(ctx) !== false).length,
        );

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
        expect(serializedAll).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');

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
