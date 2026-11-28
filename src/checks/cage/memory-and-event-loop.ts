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
const CRITICAL_HEAP_RATIO = 0.85;
const OOM_LOG_RE =
  /heap out of memory|allocation failed|err_worker_out_of_memory|fatal error:\s*reached heap limit/i;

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

/** Runs a 3-phase traffic wave under Production Cage monitoring to detect memory leaks, OOMs, and event-loop freezes. */
export const memoryAndEventLoopCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Memory Leak, OOM & Event-Loop Freeze',
  category: 'cage',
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

    const baselineCrashes = new Set(ctx.serverLogs?.getCrashIndicators() ?? []);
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
      waveCrashed = true;
      waveCrashDetail = warmupError instanceof Error ? warmupError.message : String(warmupError);
    }

    let spikeSummaryText = 'spike skipped after warmup failure';
    const warmupEndTs = Date.now();
    let spikeStartTs = warmupEndTs;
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
        waveCrashed = true;
        waveCrashDetail = spikeError instanceof Error ? spikeError.message : String(spikeError);
      }

      await sleepCancelable(COOLDOWN_MS, ctx.signal);
    }

    let livenessFailed = false;
    try {
      const livenessRes = await probeHttp({
        baseUrl: req.localUrl,
        path: primaryTarget,
        timeoutMs: 3_000,
      });
      if (livenessRes.status >= 500) {
        livenessFailed = true;
        waveCrashDetail = `post-wave health probe returned HTTP ${livenessRes.status}`;
      }
    } catch (probeError: unknown) {
      livenessFailed = true;
      waveCrashDetail =
        probeError instanceof Error ? probeError.message : String(probeError);
    }

    const newCrashes = (ctx.serverLogs?.getCrashIndicators() ?? []).filter(
      (entry) => !baselineCrashes.has(entry),
    );
    const oomLogHit = newCrashes.find((entry) => OOM_LOG_RE.test(entry.line));

    const allSamples = cage.getMetrics();
    const baselineSample = selectBaselineSample(allSamples, warmupEndTs);
    const waveSamples =
      baselineSample !== undefined
        ? allSamples.filter((sample) => sample.ts >= baselineSample.ts)
        : allSamples;

    if (waveSamples.length === 0 || baselineSample === undefined) {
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
        severity: 'info',
        summary: 'Load wave completed with no crashes, though zero Cage metrics samples arrived in time.',
        evidence: `Targets: ${targets.map((t) => sanitizeForTerminal(t)).join(', ')} (${spikeSummaryText})`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const lagSamples = waveSamples.filter((sample) => sample.ts >= spikeStartTs);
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

    const postCooldownSample = waveSamples[waveSamples.length - 1] ?? baselineSample;
    const baselineHeapMb = bytesToMb(baselineSample.heapUsedBytes);
    const peakHeapMb = bytesToMb(peakHeapBytes);
    const postCooldownHeapMb = bytesToMb(postCooldownSample.heapUsedBytes);
    const retainedDeltaMb = roundOneDecimal(
      Math.max(0, (postCooldownSample.heapUsedBytes - baselineSample.heapUsedBytes) / BYTES_PER_MB),
    );
    const windowSec = Math.max(1, (postCooldownSample.ts - baselineSample.ts) / 1_000);
    const growthRateMbPerSec = roundOneDecimal(retainedDeltaMb / windowSec);
    const headroomMb = Math.max(1, cage.memoryLimitMb - postCooldownHeapMb);
    const projectedTimeToOomSec =
      growthRateMbPerSec > 0 ? Math.round(headroomMb / growthRateMbPerSec) : null;

    const sustainedLeak =
      retainedDeltaMb >= LEAK_MIN_RETAINED_MB &&
      growthRateMbPerSec >= LEAK_MIN_GROWTH_MB_PER_SEC &&
      ((projectedTimeToOomSec !== null && projectedTimeToOomSec <= LEAK_MAX_OOM_HORIZON_SEC) ||
        postCooldownHeapMb >= cage.memoryLimitMb * CRITICAL_HEAP_RATIO);
    const eventLoopFrozen = maxElp99Ms > EVENT_LOOP_FREEZE_THRESHOLD_MS;
    const crashed = waveCrashed || livenessFailed || oomLogHit !== undefined;

    const oomProjectionLabel =
      projectedTimeToOomSec !== null ? `~${projectedTimeToOomSec}s` : 'stable';
    const evidence = [
      `Targets=[${targets.map((t) => sanitizeForTerminal(t)).join(', ')}]`,
      `CageCap=${cage.memoryLimitMb}MB`,
      `BaselineHeap=${baselineHeapMb}MB`,
      `PeakHeap=${peakHeapMb}MB`,
      `PostCooldownHeap=${postCooldownHeapMb}MB (+${retainedDeltaMb}MB retained @ ${growthRateMbPerSec}MB/s, TimeToOOM=${oomProjectionLabel})`,
      `EventLoopLag(p99=${maxElp99Ms}ms, max=${maxElMaxMs}ms)`,
      `Spike(${spikeSummaryText})`,
      ...(waveCrashDetail !== undefined
        ? [`CrashDetail=${sanitizeForTerminal(waveCrashDetail)}`]
        : []),
      ...(oomLogHit !== undefined ? [`OomLog=${sanitizeForTerminal(oomLogHit.line)}`] : []),
    ].join(' | ');

    if (crashed || sustainedLeak) {
      const reasons: string[] = [];
      if (crashed) {
        reasons.push('server crash/OOM during traffic spike');
      }
      if (sustainedLeak) {
        reasons.push(
          `unrecovered +${retainedDeltaMb}MB heap retention (${growthRateMbPerSec}MB/s -> OOM in ${oomProjectionLabel} @ ${cage.memoryLimitMb}MB)`,
        );
      }
      if (eventLoopFrozen) {
        reasons.push(`event-loop freeze p99=${maxElp99Ms}ms`);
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

    if (eventLoopFrozen) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Event-loop p99 lag spiked to ${maxElp99Ms}ms (exceeds ${EVENT_LOOP_FREEZE_THRESHOLD_MS}ms threshold) under concurrency.`,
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
      summary: `Memory stayed bounded (peak ${peakHeapMb}/${cage.memoryLimitMb} MB, retained +${retainedDeltaMb} MB) and event-loop p99 lag remained ${maxElp99Ms}ms.`,
      evidence,
      durationMs: elapsedMs(startedAt),
    };
  },
};
