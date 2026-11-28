import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  CageChaosMode,
  CageControlState,
  CageFsWriteViolation,
  CageMetricsSample,
  CageOutboundEvent,
  CageTelemetryRecord,
  CageTelemetrySummary,
} from '../types/cage.js';

export const DEFAULT_CAGE_MEMORY_MB = 512;
export const MIN_CAGE_MEMORY_MB = 128;
export const MAX_CAGE_MEMORY_MB = 4_096;

const MAX_TELEMETRY_RECORDS = 20_000;
const MAX_METRICS_SAMPLES = 5_000;
const MAX_FS_VIOLATIONS = 5_000;
const MAX_OUTBOUND_EVENTS = 10_000;
const BYTES_PER_MB = 1024 * 1024;
const VALID_CHAOS_MODES = new Set<CageChaosMode>([
  'passthrough',
  'delay',
  'status-503',
  'status-429',
]);

export interface CreateCageControllerOptions {
  readonly rootDir: string;
  readonly memoryLimitMb?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function parseTelemetryRecord(rawLine: string): CageTelemetryRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch (parseError: unknown) {
    if (parseError instanceof SyntaxError) {
      return undefined;
    }
    throw parseError;
  }

  if (!isRecord(parsed) || typeof parsed['type'] !== 'string') {
    return undefined;
  }

  const ts = parsed['ts'];
  if (!isFiniteNonNegativeNumber(ts)) {
    return undefined;
  }

  const kind = parsed['type'];
  if (kind === 'metrics') {
    const heapUsedBytes = parsed['heapUsedBytes'];
    const rssBytes = parsed['rssBytes'];
    const elp99Ms = parsed['elp99Ms'];
    const elMaxMs = parsed['elMaxMs'];
    if (
      isFiniteNonNegativeNumber(heapUsedBytes) &&
      isFiniteNonNegativeNumber(rssBytes) &&
      isFiniteNonNegativeNumber(elp99Ms) &&
      isFiniteNonNegativeNumber(elMaxMs)
    ) {
      return {
        type: 'metrics',
        ts,
        heapUsedBytes,
        rssBytes,
        elp99Ms,
        elMaxMs,
      };
    }
    return undefined;
  }

  if (kind === 'fs_write') {
    const op = parsed['op'];
    const targetPath = parsed['targetPath'];
    if (typeof op === 'string' && typeof targetPath === 'string') {
      return {
        type: 'fs_write',
        ts,
        op,
        targetPath,
      };
    }
    return undefined;
  }

  if (kind === 'outbound') {
    const method = parsed['method'];
    const host = parsed['host'];
    const path = parsed['path'];
    const chaosMode = parsed['chaosMode'];
    const aborted = parsed['aborted'];
    const durationMs = parsed['durationMs'];
    const status = parsed['status'];
    if (
      typeof method === 'string' &&
      typeof host === 'string' &&
      typeof path === 'string' &&
      typeof chaosMode === 'string' &&
      VALID_CHAOS_MODES.has(chaosMode as CageChaosMode) &&
      typeof aborted === 'boolean' &&
      isFiniteNonNegativeNumber(durationMs) &&
      (status === null || (typeof status === 'number' && Number.isInteger(status) && status >= 0))
    ) {
      return {
        type: 'outbound',
        ts,
        method,
        host,
        path,
        chaosMode: chaosMode as CageChaosMode,
        aborted,
        durationMs,
        status,
      };
    }
    return undefined;
  }

  return undefined;
}

function appendBounded<T>(target: T[], item: T, limit: number): void {
  if (target.length >= limit) {
    target.shift();
  }
  target.push(item);
}

/** Validates a Production Cage V8 heap limit in megabytes (`128..4096`). */
export function validateCageMemoryLimitMb(value: number): number {
  if (!Number.isSafeInteger(value) || value < MIN_CAGE_MEMORY_MB || value > MAX_CAGE_MEMORY_MB) {
    throw new RangeError(
      `cageMemoryLimitMb must be an integer between ${MIN_CAGE_MEMORY_MB} and ${MAX_CAGE_MEMORY_MB}, received ${String(value)}.`,
    );
  }
  return value;
}

/**
 * Host-side controller for a child Next.js process running inside CrashTest's Serverless
 * Production Cage. Manages atomic chaos control transitions, incremental NDJSON telemetry parsing,
 * and guaranteed temporary directory cleanup.
 */
export class CageController {
  public readonly rootDir: string;
  public readonly memoryLimitMb: number;
  public readonly tempDir: string;
  public readonly telemetryPath: string;
  public readonly controlPath: string;

  private readonly allRecords: CageTelemetryRecord[] = [];
  private readonly metrics: CageMetricsSample[] = [];
  private readonly fsViolations: CageFsWriteViolation[] = [];
  private readonly outboundEvents: CageOutboundEvent[] = [];

  private peakHeapBytes = 0;
  private maxEventLoopP99Ms = 0;
  private totalMetricsCount = 0;
  private totalFsViolationCount = 0;
  private totalOutboundCount = 0;

  private readOffset = 0;
  private atomicCounter = 0;
  private cleanedUp = false;
  private cleanupPromise: Promise<void> | undefined;
  private modeChain: Promise<void> = Promise.resolve();

  private constructor(options: {
    readonly rootDir: string;
    readonly memoryLimitMb: number;
    readonly tempDir: string;
    readonly telemetryPath: string;
    readonly controlPath: string;
  }) {
    this.rootDir = options.rootDir;
    this.memoryLimitMb = options.memoryLimitMb;
    this.tempDir = options.tempDir;
    this.telemetryPath = options.telemetryPath;
    this.controlPath = options.controlPath;
  }

  /** Creates a dedicated temporary directory and initializes Cage IPC files. */
  public static async create(options: CreateCageControllerOptions): Promise<CageController> {
    const memoryLimitMb = validateCageMemoryLimitMb(
      options.memoryLimitMb ?? DEFAULT_CAGE_MEMORY_MB,
    );
    const tempDir = await mkdtemp(join(tmpdir(), 'crashtest-cage-'));
    const telemetryPath = join(tempDir, 'telemetry.ndjson');
    const controlPath = join(tempDir, 'control.json');

    try {
      await writeFile(telemetryPath, '', 'utf8');
      await writeFile(controlPath, JSON.stringify({ mode: 'passthrough' }), 'utf8');
    } catch (initError: unknown) {
      await rm(tempDir, { recursive: true, force: true });
      throw initError;
    }

    return new CageController({
      rootDir: options.rootDir,
      memoryLimitMb,
      tempDir,
      telemetryPath,
      controlPath,
    });
  }

  /** Environment variables passed to the sandboxed child Next.js server process. */
  public getEnvVars(): Readonly<Record<string, string>> {
    return {
      CRASHTEST_CAGE_TELEMETRY_PATH: this.telemetryPath,
      CRASHTEST_CAGE_CONTROL_PATH: this.controlPath,
      CRASHTEST_CAGE_ROOT_DIR: this.rootDir,
    };
  }

  /** Atomically updates the active outbound chaos mode read by the child preload agent. */
  public setChaosMode(state: CageControlState | CageChaosMode): Promise<void> {
    const normalized: CageControlState = typeof state === 'string' ? { mode: state } : state;
    if (!VALID_CHAOS_MODES.has(normalized.mode)) {
      return Promise.reject(new RangeError(`Invalid Cage chaos mode "${String(normalized.mode)}".`));
    }
    if (
      normalized.delayMs !== undefined &&
      (!Number.isFinite(normalized.delayMs) || normalized.delayMs < 0)
    ) {
      return Promise.reject(
        new RangeError(`Chaos delayMs must be a non-negative finite number, received ${String(normalized.delayMs)}.`),
      );
    }

    const nextWrite = this.modeChain.then(async () => {
      if (this.cleanedUp) {
        return;
      }
      this.atomicCounter += 1;
      const tmpControl = `${this.controlPath}.tmp.${String(this.atomicCounter)}`;
      const payload = JSON.stringify({
        mode: normalized.mode,
        ...(normalized.delayMs !== undefined ? { delayMs: normalized.delayMs } : {}),
      });
      await writeFile(tmpControl, payload, 'utf8');
      await rename(tmpControl, this.controlPath);
    });

    this.modeChain = nextWrite.catch(() => undefined);
    return nextWrite;
  }

  /** Reads newly appended complete NDJSON telemetry lines into memory and returns all cached records. */
  public async readTelemetry(): Promise<readonly CageTelemetryRecord[]> {
    this.ingestIncrementalTelemetry();
    return [...this.allRecords];
  }

  /** Returns captured heap & event-loop metrics samples (ingesting any newly flushed NDJSON lines). */
  public getMetrics(): readonly CageMetricsSample[] {
    this.ingestIncrementalTelemetry();
    return [...this.metrics];
  }

  /** Returns captured outside-`/tmp` / outside-`.next` filesystem write violations. */
  public getFsWriteViolations(): readonly CageFsWriteViolation[] {
    this.ingestIncrementalTelemetry();
    return [...this.fsViolations];
  }

  /** Returns captured non-loopback outbound HTTP(S)/fetch telemetry events. */
  public getOutboundEvents(): readonly CageOutboundEvent[] {
    this.ingestIncrementalTelemetry();
    return [...this.outboundEvents];
  }

  /** Computes aggregate summary metrics suitable for verdict banners, `--json`, and dossiers. */
  public getSummary(): CageTelemetrySummary {
    this.ingestIncrementalTelemetry();
    return {
      memoryLimitMb: this.memoryLimitMb,
      sampleCount: this.totalMetricsCount,
      peakHeapMb: roundOneDecimal(this.peakHeapBytes / BYTES_PER_MB),
      maxEventLoopP99Ms: roundOneDecimal(this.maxEventLoopP99Ms),
      fsWriteViolationCount: this.totalFsViolationCount,
      outboundCallCount: this.totalOutboundCount,
    };
  }

  /**Snapshots final telemetry and removes the Cage's temporary IPC directory idempotently. */
  public cleanup(): Promise<void> {
    if (this.cleanupPromise !== undefined) {
      return this.cleanupPromise;
    }

    this.cleanupPromise = (async () => {
      await this.modeChain;
      this.ingestIncrementalTelemetry();
      this.cleanedUp = true;
      await rm(this.tempDir, { recursive: true, force: true });
    })();

    return this.cleanupPromise;
  }

  private ingestIncrementalTelemetry(): void {
    if (this.cleanedUp) {
      return;
    }

    let size: number;
    try {
      size = statSync(this.telemetryPath).size;
    } catch (statError: unknown) {
      if (statError instanceof Error) {
        return;
      }
      return;
    }

    if (size < this.readOffset) {
      this.readOffset = 0;
    }
    if (size === this.readOffset) {
      return;
    }

    const bytesToRead = size - this.readOffset;
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let fd: number | undefined;
    let bytesRead: number;
    try {
      fd = openSync(this.telemetryPath, 'r');
      bytesRead = readSync(fd, buffer, 0, bytesToRead, this.readOffset);
    } catch (readError: unknown) {
      if (readError instanceof Error) {
        return;
      }
      return;
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
      }
    }

    if (bytesRead <= 0) {
      return;
    }

    const slice = buffer.subarray(0, bytesRead);
    const lastNewlineIdx = slice.lastIndexOf(0x0a);
    if (lastNewlineIdx < 0) {
      return;
    }

    const completeText = slice.subarray(0, lastNewlineIdx).toString('utf8');
    this.readOffset += lastNewlineIdx + 1;

    for (const rawLine of completeText.split('\n')) {
      const trimmed = rawLine.trim();
      if (trimmed === '') {
        continue;
      }
      const record = parseTelemetryRecord(trimmed);
      if (record !== undefined) {
        this.recordTelemetryItem(record);
      }
    }
  }

  private recordTelemetryItem(record: CageTelemetryRecord): void {
    appendBounded(this.allRecords, record, MAX_TELEMETRY_RECORDS);

    if (record.type === 'metrics') {
      this.totalMetricsCount += 1;
      if (record.heapUsedBytes > this.peakHeapBytes) {
        this.peakHeapBytes = record.heapUsedBytes;
      }
      if (record.elp99Ms > this.maxEventLoopP99Ms) {
        this.maxEventLoopP99Ms = record.elp99Ms;
      }
      appendBounded(this.metrics, record, MAX_METRICS_SAMPLES);
      return;
    }

    if (record.type === 'fs_write') {
      this.totalFsViolationCount += 1;
      appendBounded(this.fsViolations, record, MAX_FS_VIOLATIONS);
      return;
    }

    this.totalOutboundCount += 1;
    appendBounded(this.outboundEvents, record, MAX_OUTBOUND_EVENTS);
  }
}
