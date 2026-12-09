import type { ScoreSummary } from '../core/score-summary.js';
import type { CageTelemetrySummary } from '../types/cage.js';
import type { CheckResult } from '../types/check.js';

/** A file the run wrote, shown in the footer of the report screen. */
export interface SavedFileInfo {
  readonly label: string;
  readonly path: string;
}

/**
 * Everything the finished-report screen needs. The CLI builds this from an audit result;
 * the renderer only formats it and never reads the disk, the network or the clock.
 */
export interface ReportViewModel {
  readonly version: string;
  /** The project path exactly as the user typed it. */
  readonly targetInput: string;
  /** One line describing what was found, such as "Next.js (App Router) - 12 pages, 8 API routes". */
  readonly detected: string;
  /** Local address the app was tested on, when a server was started or supplied. */
  readonly effectiveUrl?: string;
  /** All executed check results (already scrubbed of secrets). */
  readonly results: readonly CheckResult[];
  readonly summary: ScoreSummary;
  readonly cageTelemetry?: CageTelemetrySummary;
  readonly durationMs: number;
  readonly savedFiles: readonly SavedFileInfo[];
}
