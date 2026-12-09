import type { CheckContext } from '../../types/check.js';

/** How long CrashBuddy is willing to wait at each step of breaking something underneath the app. */
export interface FaultTimings {
  /** How long a page may take while everything is healthy. */
  readonly baselineTimeoutMs: number;
  /** How long a page gets to answer while something underneath is broken. */
  readonly faultTimeoutMs: number;
  /** How long a page gets to work normally again once the broken thing is back. */
  readonly recoveryWaitMs: number;
  /**
   * A page that took at least this long to answer a slow outside service waited for all of it.
   * It sits a little under the service's own delay (8 seconds) to leave room for timing noise.
   */
  readonly slowWaitThresholdMs: number;
}

export const DEFAULT_FAULT_TIMINGS: FaultTimings = {
  baselineTimeoutMs: 8_000,
  faultTimeoutMs: 12_000,
  recoveryWaitMs: 5_000,
  slowWaitThresholdMs: 7_000,
};

/** The timings for this audit: the defaults, with any the run overrides. */
export function faultTimingsOf(ctx: CheckContext): FaultTimings {
  return { ...DEFAULT_FAULT_TIMINGS, ...ctx.faultTimings };
}
