import { createRequire, syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { CageMetricsSample, CageTelemetryRecord } from '../types/cage.js';
import { patchReadOnlyFsTraps } from './cage-fs-trap.js';
import {
  createControlStateReader,
  patchGlobalFetch,
  patchNodeHttpModules,
  type NodeHttpLikeModule,
} from './cage-outbound-trap.js';

const METRICS_INTERVAL_MS = 500;
const HISTOGRAM_RESOLUTION_MS = 20;

declare global {
  var __crashtestCageInstalled: boolean | undefined;
}

function roundTwoDecimals(value: number): number {
  return Math.round(value * 100) / 100;
}

function nsToMs(nanoseconds: number): number {
  if (!Number.isFinite(nanoseconds) || nanoseconds <= 0) {
    return 0;
  }
  return roundTwoDecimals(nanoseconds / 1_000_000);
}

/**
 * Installs CrashTest's Serverless Production Cage hooks into the running child Node.js process.
 * Idempotent and quiet on stdout/stderr; exits as a no-op when telemetry env vars are absent.
 */
export function installCageAgent(): void {
  const telemetryPath = process.env['CRASHTEST_CAGE_TELEMETRY_PATH']?.trim();
  const rootDir = process.env['CRASHTEST_CAGE_ROOT_DIR']?.trim();
  const controlPath = process.env['CRASHTEST_CAGE_CONTROL_PATH']?.trim();

  if (
    telemetryPath === undefined ||
    telemetryPath === '' ||
    rootDir === undefined ||
    rootDir === '' ||
    globalThis.__crashtestCageInstalled === true
  ) {
    return;
  }
  globalThis.__crashtestCageInstalled = true;

  const require = createRequire(import.meta.url);
  const fsCjs = require('node:fs') as typeof import('node:fs') & Record<string, unknown>;
  const fsPromisesCjs = require('node:fs/promises') as Record<string, unknown>;
  const httpCjs = require('node:http') as typeof import('node:http') & NodeHttpLikeModule;
  const httpsCjs = require('node:https') as typeof import('node:https') & NodeHttpLikeModule;

  // Bind unwrapped originals BEFORE patching so telemetry/control I/O never triggers traps.
  const rawAppendFileSync = fsCjs.appendFileSync.bind(fsCjs);
  const rawReadFileSync = fsCjs.readFileSync.bind(fsCjs);
  const rawStatSync = fsCjs.statSync.bind(fsCjs);
  const rawRealpathSync = fsCjs.realpathSync.bind(fsCjs);
  const rawFetch = globalThis.fetch.bind(globalThis);
  const rawHttpRequest = httpCjs.request.bind(httpCjs);
  const rawHttpsRequest = httpsCjs.request.bind(httpsCjs);

  const emitTelemetry = (record: CageTelemetryRecord): void => {
    try {
      rawAppendFileSync(telemetryPath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (telemetryError: unknown) {
      // Telemetry write failures (e.g., during process teardown) must never crash the target app.
      if (telemetryError instanceof Error) {
        return;
      }
      return;
    }
  };

  patchReadOnlyFsTraps(
    {
      fsMod: fsCjs,
      fsPromisesMod: fsPromisesCjs,
    },
    {
      rootDir,
      telemetryPath,
      ...(controlPath !== undefined && controlPath !== '' ? { controlPath } : {}),
      realpathSyncFn: rawRealpathSync,
      constants: fsCjs.constants,
      emitViolation: emitTelemetry,
    },
  );

  const readControlState = createControlStateReader(controlPath, rawStatSync, rawReadFileSync);
  patchGlobalFetch(rawFetch, readControlState, emitTelemetry);
  patchNodeHttpModules({
    httpMod: httpCjs,
    httpsMod: httpsCjs,
    rawHttpRequest,
    rawHttpsRequest,
    readControlState,
    emitTelemetry,
  });

  syncBuiltinESMExports();

  const histogram = monitorEventLoopDelay({ resolution: HISTOGRAM_RESOLUTION_MS });
  histogram.enable();

  const emitMetricsSample = (): void => {
    const mem = process.memoryUsage();
    const hasSamples = histogram.count > 0;
    const sample: CageMetricsSample = {
      type: 'metrics',
      ts: Date.now(),
      heapUsedBytes: mem.heapUsed,
      rssBytes: mem.rss,
      elp99Ms: hasSamples ? nsToMs(histogram.percentile(99)) : 0,
      elMaxMs: hasSamples ? nsToMs(histogram.max) : 0,
    };
    histogram.reset();
    emitTelemetry(sample);
  };

  emitMetricsSample();
  const interval = setInterval(emitMetricsSample, METRICS_INTERVAL_MS);
  interval.unref();
}

installCageAgent();
