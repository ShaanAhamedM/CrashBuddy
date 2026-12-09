import { createRequire, syncBuiltinESMExports } from 'node:module';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isMainThread } from 'node:worker_threads';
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
const TEARDOWN_TELEMETRY_ERR_CODES = new Set(['ENOENT', 'ENOTDIR', 'EPIPE', 'EBADF', 'EPERM']);

declare global {
  var __crashbuddyCageInstalled: boolean | undefined;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function isNodeHttpModule(value: unknown): value is NodeHttpLikeModule {
  return (
    isRecord(value) &&
    typeof value['request'] === 'function' &&
    typeof value['get'] === 'function'
  );
}

/**
 * Installs CrashBuddy's Serverless Production Cage hooks into the running child Node.js process.
 * Idempotent and quiet on stdout/stderr; exits as a no-op when telemetry env vars are absent.
 */
export function installCageAgent(): void {
  const telemetryPath = process.env['CRASHBUDDY_CAGE_TELEMETRY_PATH']?.trim();
  const rootDir = process.env['CRASHBUDDY_CAGE_ROOT_DIR']?.trim();
  const controlPath = process.env['CRASHBUDDY_CAGE_CONTROL_PATH']?.trim();

  if (
    telemetryPath === undefined ||
    telemetryPath === '' ||
    rootDir === undefined ||
    rootDir === '' ||
    globalThis.__crashbuddyCageInstalled === true
  ) {
    return;
  }
  globalThis.__crashbuddyCageInstalled = true;

  const require = createRequire(import.meta.url);
  const rawFsUnknown: unknown = require('node:fs');
  const rawFsPromisesUnknown: unknown = require('node:fs/promises');
  const rawHttpUnknown: unknown = require('node:http');
  const rawHttpsUnknown: unknown = require('node:https');

  if (
    !isRecord(rawFsUnknown) ||
    !isRecord(rawFsPromisesUnknown) ||
    !isNodeHttpModule(rawHttpUnknown) ||
    !isNodeHttpModule(rawHttpsUnknown)
  ) {
    return;
  }

  const fsCjs = rawFsUnknown as typeof import('node:fs') & Record<string, unknown>;
  const fsPromisesCjs = rawFsPromisesUnknown;
  const httpCjs = rawHttpUnknown;
  const httpsCjs = rawHttpsUnknown;

  // Bind unwrapped originals BEFORE patching so telemetry/control I/O never triggers traps.
  const rawAppendFileSync = fsCjs.appendFileSync.bind(fsCjs);
  const rawReadFileSync = fsCjs.readFileSync.bind(fsCjs);
  const rawStatSync = fsCjs.statSync.bind(fsCjs);
  const rawRealpathSync = fsCjs.realpathSync.bind(fsCjs);
  const rawFetch = globalThis.fetch.bind(globalThis);
  const rawHttpRequest = httpCjs.request.bind(httpCjs);
  const rawHttpsRequest = httpsCjs.request.bind(httpsCjs);

  let reportedUnexpectedTelemetryError = false;
  const emitTelemetry = (record: CageTelemetryRecord): void => {
    try {
      rawAppendFileSync(telemetryPath, `${JSON.stringify(record)}\n`, 'utf8');
    } catch (telemetryError: unknown) {
      // Expected teardown races (controller already removed tmpdir on server stop) are benign.
      const code = getErrnoCode(telemetryError);
      if (code !== undefined && TEARDOWN_TELEMETRY_ERR_CODES.has(code)) {
        return;
      }
      if (!reportedUnexpectedTelemetryError) {
        reportedUnexpectedTelemetryError = true;
        const msg =
          telemetryError instanceof Error ? telemetryError.message : String(telemetryError);
        process.stderr.write(`CrashBuddy cage telemetry write warning: ${msg}\n`);
      }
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

  // Only sample V8 heap and event-loop lag on the main server thread so idle worker_threads
  // never interleave misleading small-heap samples into memory-leak calculations.
  if (!isMainThread) {
    return;
  }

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
