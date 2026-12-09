import type { AuditRunResult } from '../core/audit-runner.js';
import { formatDiscoveryOneLiner } from '../core/format-discovery.js';
import type { AuditProgressEvent, AuditProgressListener } from '../core/progress-events.js';
import { buildScoreSummary } from '../core/score-summary.js';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import { setWarningSink } from '../core/warnings.js';
import { registerShutdownHook } from '../harness/process-tree.js';
import { renderHeader } from './header.js';
import { LiveRenderer } from './live-renderer.js';
import { renderReport } from './report-view.js';
import {
  createPainter,
  detectCapabilities,
  type CapabilityStream,
  type Painter,
  type TerminalCapabilities,
} from './style.js';
import type { ReportStyle, ReportViewModel, SavedFileInfo } from './view-model.js';

export interface ScreenOutput extends CapabilityStream {
  write(chunk: string): unknown;
}

export interface ScreenSessionOptions {
  readonly output: ScreenOutput;
  readonly errorOutput: { write(chunk: string): unknown };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly version: string;
  /** The project path exactly as the user typed it. */
  readonly targetInput: string;
  /** Report style for the final screen; friendly when left out. */
  readonly style?: ReportStyle;
}

export interface ScreenSession {
  /** Feeds audit progress to the live screen. Starts the screen on the first event. */
  readonly onEvent: AuditProgressListener;
  /**
   * Takes a ready-to-print warning (already scrubbed of secrets). While the screen redraws in
   * place, warnings are held and printed by `stop()` so they cannot garble the display.
   */
  readonly onWarn: (message: string) => void;
  /** Ends the live screen, restores the cursor and prints held warnings. Safe to call twice. */
  stop(): void;
  /** The finished-run summary: score, areas, coverage, what to fix first and the launch gate. */
  renderFinalReport(audit: AuditRunResult, savedFiles: readonly SavedFileInfo[]): string;
}

const MARGIN = '  ';

function renderGateLine(passed: boolean, painter: Painter): string {
  if (passed) {
    return `${MARGIN}${painter.dim('Launch gate  passed')}`;
  }
  return `${MARGIN}${painter.red('Launch gate  failed')} ${painter.dim('(critical or high issues, exit code 1)')}`;
}

/**
 * Owns the terminal screen for one `run`: the live checklist while the audit works, and the
 * final report afterwards. The audit never depends on it; if the screen breaks it reports that
 * once as a warning and the audit carries on.
 */
export function createScreenSession(options: ScreenSessionOptions): ScreenSession {
  const caps: TerminalCapabilities = detectCapabilities(options.output, options.env);
  const painter = createPainter(caps);
  const heldWarnings: string[] = [];

  let started = false;
  let stopped = false;

  const writeWarning = (message: string): void => {
    if (caps.animate && !stopped) {
      heldWarnings.push(message);
      return;
    }
    options.errorOutput.write(message);
  };

  const renderer = new LiveRenderer({
    output: options.output,
    caps,
    painter,
    // The detected stack appears on the "Reading your files" line once discovery finishes.
    header: renderHeader(
      {
        version: options.version,
        targetInput: options.targetInput,
        detected: '',
      },
      caps,
      painter,
    ),
    onError: (error) => {
      writeWarning(
        `Warning: the live screen stopped updating: ${sanitizeSingleLineForTerminal(error.message)}\n`,
      );
    },
  });

  let unregisterShutdown: (() => void) | undefined;
  let restoreWarningSink: (() => void) | undefined;

  const onEvent = (event: AuditProgressEvent): void => {
    if (stopped) {
      return;
    }
    if (!started) {
      started = true;
      // Any warning written while the screen redraws (from any check or harness) is held too.
      restoreWarningSink = setWarningSink(writeWarning);
      // Ctrl-C, SIGTERM or an exit must not leave the cursor hidden. The shared shutdown
      // coordinator calls `stop` on a signal and `forceKillSync` on exit; both just stop the screen.
      unregisterShutdown = registerShutdownHook({
        stop: async () => {
          renderer.stop();
        },
        forceKillSync: () => {
          renderer.stop();
        },
      });
      renderer.start();
    }
    renderer.handle(event);
  };

  const stop = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    unregisterShutdown?.();
    renderer.stop();
    // Restore after the screen is stopped, so warnings raised during teardown still print once.
    restoreWarningSink?.();
    for (const warning of heldWarnings.splice(0)) {
      options.errorOutput.write(warning);
    }
  };

  const renderFinalReport = (
    audit: AuditRunResult,
    savedFiles: readonly SavedFileInfo[],
  ): string => {
    const model: ReportViewModel = {
      version: options.version,
      ...(options.style !== undefined ? { style: options.style } : {}),
      targetInput: options.targetInput,
      detected: formatDiscoveryOneLiner(audit.discovery),
      ...(audit.effectiveUrl !== undefined ? { effectiveUrl: audit.effectiveUrl } : {}),
      results: audit.results,
      summary: buildScoreSummary(audit.results),
      ...(audit.cageTelemetry !== undefined ? { cageTelemetry: audit.cageTelemetry } : {}),
      durationMs: audit.durationMs,
      savedFiles,
    };
    const body = renderReport(model, caps, painter);
    // One blank line after the live block, the report, then the gate result.
    return `\n${body}\n${renderGateLine(audit.launchGatePassed, painter)}\n\n`;
  };

  return { onEvent, onWarn: writeWarning, stop, renderFinalReport };
}
