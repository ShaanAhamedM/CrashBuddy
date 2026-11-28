export type CageChaosMode = 'passthrough' | 'delay' | 'status-503' | 'status-429';

export interface CageControlState {
  readonly mode: CageChaosMode;
  readonly delayMs?: number;
}

export interface CageMetricsSample {
  readonly type: 'metrics';
  readonly ts: number;
  readonly heapUsedBytes: number;
  readonly rssBytes: number;
  readonly elp99Ms: number;
  readonly elMaxMs: number;
}

export interface CageFsWriteViolation {
  readonly type: 'fs_write';
  readonly ts: number;
  readonly op: string;
  readonly targetPath: string;
}

export interface CageOutboundEvent {
  readonly type: 'outbound';
  readonly ts: number;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly chaosMode: CageChaosMode;
  readonly aborted: boolean;
  readonly durationMs: number;
  readonly status: number | null;
}

export type CageTelemetryRecord =
  | CageMetricsSample
  | CageFsWriteViolation
  | CageOutboundEvent;

export interface CageTelemetrySummary {
  readonly memoryLimitMb: number;
  readonly sampleCount: number;
  readonly peakHeapMb: number;
  readonly maxEventLoopP99Ms: number;
  readonly fsWriteViolationCount: number;
  readonly outboundCallCount: number;
}
