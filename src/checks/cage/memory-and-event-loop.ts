import { isSignalAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CageMetricsSample } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, probeHttp } from '../http-probe.js';
import { runAutocannonBurst } from '../load/autocannon-runner.js';
import { requireLoadTargetUrl } from '../load/local-guard.js';
import {
  selectCageApiGetTargets,
  selectCagePageTargets,
  sleepCancelable,
} from './route-targets.js';

const CHECK_ID = 'cage/memory-and-event-loop';
const BYTES_PER_MB = 1024 * 1024;
const WARMUP_CONNECTIONS = 4;
const WARMUP_DURATION_SECONDS = 1;
const WARMUP_SETTLE_MS = 550;
const SPIKE_CONNECTIONS = 25;
const SPIKE_DURATION_SECONDS = 3;
const COOLDOWN_MS = 2_100;
const EVENT_LOOP_FREEZE_THRESHOLD_MS = 200;
const LEAK_MIN_RETAINED_MB = 12;
const LEAK_MIN_GROWTH_MB_PER_SEC = 1.5;
const LEAK_MAX_OOM_HORIZON_SEC = 300;
const LEAK_MIN_RETENTION_RATIO = 0.6;
const LEAK_MIN_FLOOR_RISE_MB = 2;
const CRITICAL_HEAP_RATIO = 0.85;
const OOM_LOG_RE =
  /heap out of memory|allocation failed|err_worker_out_of_memory|fatal error:\s*reached heap limit/i;

export interface CageMemoryWaveAnalysis {
  readonly baselineHeapMb: number;
  readonly peakHeapMb: number;
  readonly postCooldownHeapMb: number;
  readonly retainedDeltaMb: number;
  readonly retentionRatio: number;
  readonly growthRateMbPerSec: number;
  readonly projectedTimeToOomSec: number | null;
  readonly maxElp99Ms: number;
  readonly maxElMaxMs: number;
  readonly sustainedLeak: boolean;
  readonly eventLoopFrozen: boolean;
}

function roundOneDecimal(value: number): number {
  return Math.round(value * 10) / 10;
}

function bytesToMb(bytes: number): number {
  return roundOneDecimal(bytes / BYTES_PER_MB);
}

function selectBaselineSample(
  samples: readonly CageMetricsSample[],
  warmupEndTs: number,
): CageMetricsSample | undefined {
  if (samples.length === 0) {
    return undefined;
  }
  const atOrAfterWarmup = samples.find((sample) => sample.ts >= warmupEndTs);
  return atOrAfterWarmup ?? samples[samples.length - 1];
}

function minHeapBytes(samples: readonly CageMetricsSample[]): number {
  let minVal = samples[0]?.heapUsedBytes ?? 0;
  for (const sample of samples) {
    if (sample.heapUsedBytes < minVal) {
      minVal = sample.heapUsedBytes;
    }
  }
  return minVal;
}

/**
 * Evaluates Cage heap and event-loop telemetry across warmup, spike, and cooldown windows.
 * Distinguishes genuine sustained memory leaks from normal V8 GC sawtooths by measuring the
 * cooldown heap floor, retention ratio relative to spike peak, and half-over-half floor rise.
 */
export function analyzeCageMemoryWave(options: {
  readonly samples: readonly CageMetricsSample[];
  readonly warmupEndTs: number;
  readonly spikeStartTs: number;
  readonly spikeEndTs: number;
  readonly memoryLimitMb: number;
}): CageMemoryWaveAnalysis | undefined {
  const baselineSample = selectBaselineSample(options.samples, options.warmupEndTs);
  if (baselineSample === undefined) {
    return undefined;
  }

  const waveSamples = options.samples.filter((sample) => sample.ts >= baselineSample.ts);
  if (waveSamples.length === 0) {
    return undefined;
  }

  const lagSamples = waveSamples.filter((sample) => sample.ts >= options.spikeStartTs);
  const eventLoopSamples = lagSamples.length > 0 ? lagSamples : waveSamples;

  let peakHeapBytes = baselineSample.heapUsedBytes;
  let maxElp99Ms = 0;
  let maxElMaxMs = 0;
  for (const sample of waveSamples) {
    if (sample.heapUsedBytes > peakHeapBytes) {
      peakHeapBytes = sample.heapUsedBytes;
    }
  }
  for (const sample of eventLoopSamples) {
    if (sample.elp99Ms > maxElp99Ms) {
      maxElp99Ms = sample.elp99Ms;
    }
    if (sample.elMaxMs > maxElMaxMs) {
      maxElMaxMs = sample.elMaxMs;
    }
  }

  // Use the lowest heap reading observed during cooldown (not only the single final tick) so
  // normal V8 GC cycles that reclaim temporary allocations during cooldown are credited accurately.
  const cooldownSamples = waveSamples.filter((sample) => sample.ts >= options.spikeEndTs);
  const effectiveCooldownSamples =
    cooldownSamples.length > 0
      ? cooldownSamples
      : [waveSamples[waveSamples.length - 1] ?? baselineSample];
  let cooldownFloorSample = effectiveCooldownSamples[0] ?? baselineSample;
  for (const sample of effectiveCooldownSamples) {
    if (sample.heapUsedBytes < cooldownFloorSample.heapUsedBytes) {
      cooldownFloorSample = sample;
    }
  }

  const baselineHeapMb = bytesToMb(baselineSample.heapUsedBytes);
  const peakHeapMb = bytesToMb(peakHeapBytes);
  const postCooldownHeapMb = bytesToMb(cooldownFloorSample.heapUsedBytes);
  const peakDeltaMb = Math.max(0, (peakHeapBytes - baselineSample.heapUsedBytes) / BYTES_PER_MB);
  const retainedDeltaMb = roundOneDecimal(
    Math.max(0, (cooldownFloorSample.heapUsedBytes - baselineSample.heapUsedBytes) / BYTES_PER_MB),
  );
  const retentionRatio =
    peakDeltaMb > 0 ? Math.min(1, Math.round((retainedDeltaMb / peakDeltaMb) * 100) / 100) : 0;

  const latestSample = waveSamples[waveSamples.length - 1] ?? cooldownFloorSample;
  const windowSec = Math.max(1, (latestSample.ts - baselineSample.ts) / 1_000);
  const growthRateMbPerSec = roundOneDecimal(retainedDeltaMb / windowSec);
  const headroomMb = Math.max(1, options.memoryLimitMb - postCooldownHeapMb);
  const projectedTimeToOomSec =
    growthRateMbPerSec > 0 ? Math.round(headroomMb / growthRateMbPerSec) : null;

  // Check whether the heap floor actually rose during the spike itself (excluding the pre-spike
  // baseline so a one-time cold-start cache fill that plateaus flat is not flagged as a linear leak).
  const spikeAndCooldownSamples = waveSamples.filter((sample) => sample.ts >= options.spikeStartTs);
  let floorRoseAcrossWave = true;
  if (spikeAndCooldownSamples.length >= 4) {
    const mid = Math.floor(spikeAndCooldownSamples.length / 2);
    const firstHalfMinMb = minHeapBytes(spikeAndCooldownSamples.slice(0, mid)) / BYTES_PER_MB;
    const secondHalfMinMb = minHeapBytes(spikeAndCooldownSamples.slice(mid)) / BYTES_PER_MB;
    floorRoseAcrossWave = secondHalfMinMb - firstHalfMinMb >= LEAK_MIN_FLOOR_RISE_MB;
  }

  const nearHeapCap = postCooldownHeapMb >= options.memoryLimitMb * CRITICAL_HEAP_RATIO;
  const sustainedLeak =
    retainedDeltaMb >= LEAK_MIN_RETAINED_MB &&
    growthRateMbPerSec >= LEAK_MIN_GROWTH_MB_PER_SEC &&
    (nearHeapCap ||
      (retentionRatio >= LEAK_MIN_RETENTION_RATIO &&
        floorRoseAcrossWave &&
        projectedTimeToOomSec !== null &&
        projectedTimeToOomSec <= LEAK_MAX_OOM_HORIZON_SEC));

  const eventLoopFrozen = maxElp99Ms > EVENT_LOOP_FREEZE_THRESHOLD_MS;

  return {
    baselineHeapMb,
    peakHeapMb,
    postCooldownHeapMb,
    retainedDeltaMb,
    retentionRatio,
    growthRateMbPerSec,
    projectedTimeToOomSec,
    maxElp99Ms,
    maxElMaxMs,
    sustainedLeak,
    eventLoopFrozen,
  };
}

/** Runs a 3-phase traffic wave under Production Cage monitoring to detect memory leaks, OOMs, and event-loop freezes. */
export const memoryAndEventLoopCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Memory Leak, OOM & Event-Loop Freeze',
  category: 'cage',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();

    if (ctx.cage === undefined) {
      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped memory and event-loop check (Production Cage not active).',
        evidence: 'Run without --no-cage against a local Next.js build to enable V8 heap and event-loop telemetry.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const pages = selectCagePageTargets(ctx, 1);
    const apis = selectCageApiGetTargets(ctx, 4);
    const targets = Array.from(new Set([...pages, ...apis]));
    if (targets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No eligible routes available for Cage load wave testing.',
        evidence: 'All static page and GET API routes were excluded by --ignore-routes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const primaryTarget = targets[0] ?? '/';
    const cage = ctx.cage;
    await cage.setChaosMode({ mode: 'passthrough' });

    const logCursor = ctx.serverLogs?.getCursor() ?? 0;
    let waveCrashed = false;
    let waveCrashDetail: string | undefined;

    try {
      await runAutocannonBurst({
        baseUrl: req.localUrl,
        path: primaryTarget,
        paths: targets,
        method: 'GET',
        connections: WARMUP_CONNECTIONS,
        durationSeconds: WARMUP_DURATION_SECONDS,
        timeoutSeconds: 5,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
    } catch (warmupError: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw warmupError;
      }
      waveCrashed = true;
      waveCrashDetail = warmupError instanceof Error ? warmupError.message : String(warmupError);
    }

    let spikeSummaryText = 'spike skipped after warmup failure';
    const warmupEndTs = Date.now();
    let spikeStartTs = warmupEndTs;
    let spikeEndTs = warmupEndTs;
    if (!waveCrashed) {
      await sleepCancelable(WARMUP_SETTLE_MS, ctx.signal);
      spikeStartTs = Date.now();

      try {
        const spikeMetrics = await runAutocannonBurst({
          baseUrl: req.localUrl,
          path: primaryTarget,
          paths: targets,
          method: 'GET',
          connections: SPIKE_CONNECTIONS,
          durationSeconds: SPIKE_DURATION_SECONDS,
          timeoutSeconds: 5,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        spikeSummaryText = `${spikeMetrics.totalRequests} reqs, 5xx=${spikeMetrics.status5xx}, timeouts=${spikeMetrics.timeouts}, errors=${spikeMetrics.errors}`;
      } catch (spikeError: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw spikeError;
        }
        waveCrashed = true;
        waveCrashDetail = spikeError instanceof Error ? spikeError.message : String(spikeError);
      }

      spikeEndTs = Date.now();
      await sleepCancelable(COOLDOWN_MS, ctx.signal);
    }

    let livenessFailed = false;
    try {
      const livenessRes = await probeHttp({
        baseUrl: req.localUrl,
        path: primaryTarget,
        timeoutMs: 3_000,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (isSignalAborted(ctx.signal)) {
        throw new Error('Memory and event-loop check aborted.');
      }
      if (livenessRes.status >= 500) {
        livenessFailed = true;
        waveCrashDetail = `post-wave health probe returned HTTP ${livenessRes.status}`;
      }
    } catch (probeError: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw probeError;
      }
      livenessFailed = true;
      waveCrashDetail =
        probeError instanceof Error ? probeError.message : String(probeError);
    }

    const newCrashes = ctx.serverLogs?.getFatalCrashIndicatorsSince(logCursor) ?? [];
    const oomLogHit = newCrashes.find((entry) => OOM_LOG_RE.test(entry.line));

    const analysis = analyzeCageMemoryWave({
      samples: cage.getMetrics(),
      warmupEndTs,
      spikeStartTs,
      spikeEndTs,
      memoryLimitMb: cage.memoryLimitMb,
    });

    if (analysis === undefined) {
      if (waveCrashed || livenessFailed || oomLogHit !== undefined || newCrashes.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'critical',
          summary: 'Server crashed or ran out of memory under Cage load wave before telemetry stabilized.',
          evidence: sanitizeForTerminal(
            waveCrashDetail ?? oomLogHit?.line ?? newCrashes[0]?.line ?? 'Server became unreachable.',
          ),
          affectedTarget: targets.map((t) => sanitizeForTerminal(t)).join(', '),
          fixHint:
            'Eliminate global/module-scope response accumulation and heavy synchronous CPU loops in request handlers.',
          durationMs: elapsedMs(startedAt),
        };
      }

      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped memory analysis: zero Cage metrics samples arrived from the target process.',
        evidence: `Targets: ${targets.map((t) => sanitizeForTerminal(t)).join(', ')} (${spikeSummaryText})`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const crashed = waveCrashed || livenessFailed || oomLogHit !== undefined;
    const oomProjectionLabel =
      analysis.projectedTimeToOomSec !== null ? `~${analysis.projectedTimeToOomSec}s` : 'stable';
    const evidence = [
      `Targets=[${targets.map((t) => sanitizeForTerminal(t)).join(', ')}]`,
      `CageCap=${cage.memoryLimitMb}MB`,
      `BaselineHeap=${analysis.baselineHeapMb}MB`,
      `PeakHeap=${analysis.peakHeapMb}MB`,
      `PostCooldownHeap=${analysis.postCooldownHeapMb}MB (+${analysis.retainedDeltaMb}MB retained, ratio=${Math.round(analysis.retentionRatio * 100)}%, @ ${analysis.growthRateMbPerSec}MB/s, TimeToOOM=${oomProjectionLabel})`,
      `EventLoopLag(p99=${analysis.maxElp99Ms}ms, max=${analysis.maxElMaxMs}ms)`,
      `Spike(${spikeSummaryText})`,
      ...(waveCrashDetail !== undefined
        ? [`CrashDetail=${sanitizeForTerminal(waveCrashDetail)}`]
        : []),
      ...(oomLogHit !== undefined ? [`OomLog=${sanitizeForTerminal(oomLogHit.line)}`] : []),
    ].join(' | ');

    if (crashed || analysis.sustainedLeak) {
      const reasons: string[] = [];
      if (crashed) {
        reasons.push('server crash/OOM during traffic spike');
      }
      if (analysis.sustainedLeak) {
        reasons.push(
          `unrecovered +${analysis.retainedDeltaMb}MB heap retention (${analysis.growthRateMbPerSec}MB/s -> OOM in ${oomProjectionLabel} @ ${cage.memoryLimitMb}MB)`,
        );
      }
      if (analysis.eventLoopFrozen) {
        reasons.push(`event-loop freeze p99=${analysis.maxElp99Ms}ms`);
      }

      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Production Cage detected ${reasons.join(' + ')}.`,
        evidence,
        affectedTarget: targets.map((t) => sanitizeForTerminal(t)).join(', '),
        fixHint:
          'Remove module/global-scoped in-memory caches or unbounded request arrays so GC can reclaim memory after bursts, and move CPU-heavy aggregation into workers or async streams.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (analysis.eventLoopFrozen) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Event-loop p99 lag spiked to ${analysis.maxElp99Ms}ms (exceeds ${EVENT_LOOP_FREEZE_THRESHOLD_MS}ms threshold) under concurrency.`,
        evidence,
        affectedTarget: targets.map((t) => sanitizeForTerminal(t)).join(', '),
        fixHint:
          'Eliminate synchronous blocking loops, large sync JSON/crypto transforms, or sync file I/O inside Next.js request handlers; yield or offload CPU work.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Memory stayed bounded (peak ${analysis.peakHeapMb}/${cage.memoryLimitMb} MB, retained +${analysis.retainedDeltaMb} MB) and event-loop p99 lag remained ${analysis.maxElp99Ms}ms.`,
      evidence,
      durationMs: elapsedMs(startedAt),
    };
  },
};
