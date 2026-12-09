import { closeSync, openSync, readSync, rmSync, statSync } from 'node:fs';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeScrubbedWarning } from '../core/warnings.js';
import { getFsErrorCode, isFsMissingError } from '../discovery/fs-utils.js';
import type {
  CageChaosMode,
  CageControlState,
  CageFsWriteViolation,
  CageMetricsSample,
  CageOutboundEvent,
  CageTelemetryRecord,
  CageTelemetrySummary,
} from '../types/cage.js';
import { registerShutdownHook } from './process-tree.js';

export const DEFAULT_CAGE_MEMORY_MB = 512;
export const MIN_CAGE_MEMORY_MB = 128;
export const MAX_CAGE_MEMORY_MB = 4_096;

const MAX_TELEMETRY_RECORDS = 20_000;
const MAX_METRICS_SAMPLES = 5_000;
const MAX_FS_VIOLATIONS = 5_000;
const MAX_OUTBOUND_EVENTS = 10_000;
const TELEMETRY_READ_CHUNK_BYTES = 256 * 1024;
const BYTES_PER_MB = 1024 * 1024;
const DEFAULT_RENAME_MAX_ATTEMPTS = 5;
const DEFAULT_RENAME_RETRY_DELAY_MS = 15;
const TRANSIENT_RENAME_ERROR_CODES: ReadonlySet<string> = new Set([
  'EPERM',
  'EBUSY',
  'EACCES',
]);

export interface RenameWithRetryOptions {
  readonly renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readonly maxAttempts?: number;
  readonly baseDelayMs?: number;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

export interface CreateCageControllerOptions {
  readonly rootDir: string;
  readonly memoryLimitMb?: number;
}

interface SequencedOutboundEvent {
  readonly seq: number;
  readonly event: CageOutboundEvent;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseChaosMode(value: unknown): CageChaosMode | undefined {
  if (
    value === 'passthrough' ||
    value === 'delay' ||
    value === 'status-503' ||
    value === 'status-429'
  ) {
    return value;
  }
  return undefined;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function isTransientRenameError(error: unknown): boolean {
  const code = getFsErrorCode(error);
  return code !== undefined && TRANSIENT_RENAME_ERROR_CODES.has(code);
}

function sleepDelay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref();
  });
}

/**
 * Atomically renames a file with bounded retries on transient Windows file-lock errors
 * (`EPERM`, `EBUSY`, `EACCES`) that can occur when the child process concurrently reads the file.
 */
export async function renameWithTransientRetry(
  sourcePath: string,
  targetPath: string,
  options: RenameWithRetryOptions = {},
): Promise<void> {
  const renameFn = options.renameFn ?? rename;
  const maxAttempts = options.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS;
  const sleepFn = options.sleepFn ?? sleepDelay;

  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) {
    throw new RangeError(
      `maxAttempts must be a positive integer, received ${String(maxAttempts)}.`,
    );
  }
  if (!Number.isFinite(baseDelayMs) || baseDelayMs < 0) {
    throw new RangeError(
      `baseDelayMs must be a non-negative finite number, received ${String(baseDelayMs)}.`,
    );
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await renameFn(sourcePath, targetPath);
      return;
    } catch (renameError: unknown) {
      lastError = renameError;
      if (!isTransientRenameError(renameError)) {
        throw renameError;
      }
      if (attempt < maxAttempts) {
        await sleepFn(baseDelayMs * attempt);
      }
    }
  }

  const code = getFsErrorCode(lastError) ?? 'UNKNOWN';
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new Error(
    `Failed to rename "${sourcePath}" to "${targetPath}" after ${String(maxAttempts)} attempts (${code}): ${detail}`,
    { cause: lastError },
  );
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
    const chaosMode = parseChaosMode(parsed['chaosMode']);
    const aborted = parsed['aborted'];
    const durationMs = parsed['durationMs'];
    const status = parsed['status'];
    if (
      typeof method === 'string' &&
      typeof host === 'string' &&
      typeof path === 'string' &&
      chaosMode !== undefined &&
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
        chaosMode,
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
 * Host-side controller for a child Next.js process running inside CrashBuddy's Serverless
 * Production Cage. Manages atomic chaos control transitions, bounded chunked incremental NDJSON
 * telemetry parsing, monotonic outbound cursors, and signal-safe temporary directory cleanup.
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
  private readonly outboundEvents: SequencedOutboundEvent[] = [];

  private peakHeapBytes = 0;
  private maxEventLoopP99Ms = 0;
  private totalMetricsCount = 0;
  private totalFsViolationCount = 0;
  private totalOutboundCount = 0;

  private readOffset = 0;
  private atomicCounter = 0;
  private currentMode: CageChaosMode = 'passthrough';
  private cleaningUp = false;
  private cleanedUp = false;
  private cleanupPromise: Promise<void> | undefined;
  private modeChain: Promise<void> = Promise.resolve();
  private unregisterShutdown: (() => void) | undefined;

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

    this.unregisterShutdown = registerShutdownHook({
      stop: async () => {
        try {
          await this.cleanup();
        } catch (cleanupErr: unknown) {
          const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
          writeScrubbedWarning(
            `Warning: failed cleaning up Cage temp dir during shutdown: ${detail}`,
          );
        }
      },
      forceKillSync: () => {
        this.cleanupSync();
      },
    });
  }

  /** Creates a dedicated temporary directory and initializes Cage IPC files. */
  public static async create(options: CreateCageControllerOptions): Promise<CageController> {
    const memoryLimitMb = validateCageMemoryLimitMb(
      options.memoryLimitMb ?? DEFAULT_CAGE_MEMORY_MB,
    );
    const tempDir = await mkdtemp(join(tmpdir(), 'crashbuddy-cage-'));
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
      CRASHBUDDY_CAGE_TELEMETRY_PATH: this.telemetryPath,
      CRASHBUDDY_CAGE_CONTROL_PATH: this.controlPath,
      CRASHBUDDY_CAGE_ROOT_DIR: this.rootDir,
    };
  }

  /** Returns the most recently requested outbound chaos mode. */
  public getCurrentChaosMode(): CageChaosMode {
    return this.currentMode;
  }

  /** Atomically updates the active outbound chaos mode read by the child preload agent. */
  public setChaosMode(state: CageControlState | CageChaosMode): Promise<void> {
    const normalized: CageControlState = typeof state === 'string' ? { mode: state } : state;
    if (parseChaosMode(normalized.mode) === undefined) {
      return Promise.reject(new RangeError(`Invalid Cage chaos mode "${String(normalized.mode)}".`));
    }
    if (
      normalized.delayMs !== undefined &&
      (!Number.isFinite(normalized.delayMs) || normalized.delayMs < 0)
    ) {
      return Promise.reject(
        new RangeError(
          `Chaos delayMs must be a non-negative finite number, received ${String(normalized.delayMs)}.`,
        ),
      );
    }

    const nextWrite = this.modeChain.then(async () => {
      if (this.cleaningUp || this.cleanedUp) {
        return;
      }
      this.atomicCounter += 1;
      const tmpControl = `${this.controlPath}.tmp.${String(this.atomicCounter)}`;
      const payload = JSON.stringify({
        mode: normalized.mode,
        ...(normalized.delayMs !== undefined ? { delayMs: normalized.delayMs } : {}),
      });
      try {
        await writeFile(tmpControl, payload, 'utf8');
        await renameWithTransientRetry(tmpControl, this.controlPath);
        this.currentMode = normalized.mode;
      } catch (writeError: unknown) {
        await rm(tmpControl, { force: true }).catch((rmErr: unknown) => {
          if (!isFsMissingError(rmErr)) {
            const detail = rmErr instanceof Error ? rmErr.message : String(rmErr);
            writeScrubbedWarning(`Warning: failed removing temporary control file: ${detail}`);
          }
        });
        throw writeError;
      }
    });

    this.modeChain = nextWrite.catch(() => undefined);
    return nextWrite;
  }

  /** Runs an async callback under a temporary chaos mode and always resets back to `passthrough`. */
  public async withChaosMode<T>(
    state: CageControlState | CageChaosMode,
    fn: () => Promise<T>,
  ): Promise<T> {
    await this.setChaosMode(state);
    try {
      return await fn();
    } finally {
      await this.setChaosMode({ mode: 'passthrough' });
    }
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
    return this.outboundEvents.map((entry) => entry.event);
  }

  /**
   * Returns a monotonically increasing outbound cursor that remains accurate even if the
   * bounded `outboundEvents` ring buffer reaches `MAX_OUTBOUND_EVENTS`.
   */
  public getOutboundCursor(): number {
    this.ingestIncrementalTelemetry();
    return this.totalOutboundCount;
  }

  /** Returns all retained outbound events recorded strictly after `cursor`. */
  public getOutboundEventsSince(cursor: number): readonly CageOutboundEvent[] {
    this.ingestIncrementalTelemetry();
    const matched: CageOutboundEvent[] = [];
    for (const entry of this.outboundEvents) {
      if (entry.seq > cursor) {
        matched.push(entry.event);
      }
    }
    return matched;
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

  /** Snapshots final telemetry and removes the Cage's temporary IPC directory idempotently. */
  public cleanup(): Promise<void> {
    if (this.cleanupPromise !== undefined) {
      return this.cleanupPromise;
    }

    this.cleaningUp = true;
    this.detachShutdownHook();

    this.cleanupPromise = (async () => {
      await this.modeChain;
      this.ingestIncrementalTelemetry();
      this.cleanedUp = true;
      this.currentMode = 'passthrough';
      // Windows can briefly hold files open right after the child exits, so retry before giving up.
      await rm(this.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    })();

    return this.cleanupPromise;
  }

  private detachShutdownHook(): void {
    if (this.unregisterShutdown !== undefined) {
      this.unregisterShutdown();
      this.unregisterShutdown = undefined;
    }
  }

  private cleanupSync(): void {
    this.cleaningUp = true;
    this.cleanedUp = true;
    this.currentMode = 'passthrough';
    this.detachShutdownHook();
    try {
      rmSync(this.tempDir, { recursive: true, force: true });
    } catch (rmError: unknown) {
      if (!isFsMissingError(rmError)) {
        const detail = rmError instanceof Error ? rmError.message : String(rmError);
        writeScrubbedWarning(`Warning: failed synchronous Cage temp dir cleanup: ${detail}`);
      }
    }
  }

  private ingestIncrementalTelemetry(): void {
    if (this.cleanedUp) {
      return;
    }

    let size: number;
    try {
      size = statSync(this.telemetryPath).size;
    } catch (statError: unknown) {
      if (isFsMissingError(statError)) {
        return;
      }
      throw new Error(`Failed to stat Cage telemetry file "${this.telemetryPath}".`, {
        cause: statError,
      });
    }

    if (size < this.readOffset) {
      this.readOffset = 0;
    }
    if (size === this.readOffset) {
      return;
    }

    let fd: number | undefined;
    try {
      fd = openSync(this.telemetryPath, 'r');
      const chunkBuf = Buffer.allocUnsafe(TELEMETRY_READ_CHUNK_BYTES);

      while (this.readOffset < size) {
        const remaining = size - this.readOffset;
        const toRead = Math.min(remaining, TELEMETRY_READ_CHUNK_BYTES);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, this.readOffset);
        if (bytesRead <= 0) {
          break;
        }

        const slice = chunkBuf.subarray(0, bytesRead);
        const lastNewlineIdx = slice.lastIndexOf(0x0a);
        if (lastNewlineIdx < 0) {
          // If a single line exceeds our entire 256 KB chunk buffer without a newline, discard it
          // so a runaway malformed write can never stall incremental ingestion forever.
          if (bytesRead >= TELEMETRY_READ_CHUNK_BYTES) {
            this.readOffset += bytesRead;
            continue;
          }
          // Otherwise, leave readOffset before the incomplete trailing line until the writer flushes '\n'.
          break;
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
    } catch (readError: unknown) {
      if (isFsMissingError(readError)) {
        return;
      }
      throw new Error(`Failed reading Cage telemetry file "${this.telemetryPath}".`, {
        cause: readError,
      });
    } finally {
      if (fd !== undefined) {
        closeSync(fd);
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
    appendBounded(
      this.outboundEvents,
      { seq: this.totalOutboundCount, event: record },
      MAX_OUTBOUND_EVENTS,
    );
  }
}
