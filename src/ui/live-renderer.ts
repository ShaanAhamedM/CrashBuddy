import type {
  AuditProgressEvent,
  AuditStageId,
  AuditStageStatus,
} from '../core/progress-events.js';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import type { CheckSeverity } from '../types/check.js';
import { getSymbols, type Painter, type Symbols, type TerminalCapabilities } from './style.js';
import { padEndVisible, truncateVisible, visibleWidth } from './text-layout.js';

const ESC = '\u001b';
const HIDE_CURSOR = `${ESC}[?25l`;
const SHOW_CURSOR = `${ESC}[?25h`;
const ERASE_LINE = `${ESC}[2K`;

const MARGIN = '  ';
const FAILURE_INDENT = '      ';
const MAX_VISIBLE_FAILURES = 8;
const SPINNER_INTERVAL_MS = 80;

const STAGE_ORDER: readonly AuditStageId[] = ['discovery', 'server', 'checks', 'cleanup'];

const STAGE_LABELS: Readonly<Record<AuditStageId, string>> = {
  discovery: 'Reading your files',
  server: 'Starting your app',
  checks: 'Running checks',
  cleanup: 'Cleaning up',
};

export interface LiveOutput {
  write(chunk: string): unknown;
}

export interface LiveRendererOptions {
  readonly output: LiveOutput;
  readonly caps: TerminalCapabilities;
  readonly painter: Painter;
  readonly header: string;
  /**
   * Called at most once, with the first error the renderer hit while writing (for example a closed
   * pipe). The renderer never throws into the audit; this is how the caller learns the screen broke.
   * The callback must not throw.
   */
  readonly onError?: (error: Error) => void;
}

interface StageState {
  status: AuditStageStatus;
  detail: string;
}

interface FailedCheckEntry {
  readonly id: string;
  readonly severity: CheckSeverity;
}

function colorSeverity(severity: CheckSeverity, painter: Painter): string {
  switch (severity) {
    case 'critical':
    case 'high':
      return painter.red(severity);
    case 'medium':
    case 'low':
      return painter.yellow(severity);
    case 'info':
      return painter.dim(severity);
  }
}

export class LiveRenderer {
  private readonly output: LiveOutput;
  private readonly caps: TerminalCapabilities;
  private readonly painter: Painter;
  private readonly symbols: Symbols;
  private readonly ellipsis: string;
  private readonly header: string;
  private readonly onError: ((error: Error) => void) | undefined;
  private readonly detailColumn: number;
  private readonly severityColumn: number;

  private readonly stages = new Map<AuditStageId, StageState>();
  private readonly visibleFailures: FailedCheckEntry[] = [];
  private totalFailures = 0;
  private checksDone = 0;
  private checksTotal = 0;

  private started = false;
  private stopped = false;
  private cursorHidden = false;
  private overflowPrinted = false;
  private spinnerIndex = 0;
  private renderedLines = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private errorReported = false;

  public constructor(options: LiveRendererOptions) {
    this.output = options.output;
    this.caps = options.caps;
    this.painter = options.painter;
    this.symbols = getSymbols(options.caps);
    this.ellipsis = options.caps.unicode ? '…' : '...';
    this.header = options.header;
    this.onError = options.onError;

    // Fixed right-hand column shared across all stage lines, adapting cleanly to 60..100 widths.
    // Kept close to the labels so long details, like the detected stack, have room to show in full.
    this.detailColumn = Math.min(30, Math.max(24, Math.floor(options.caps.width * 0.32)));
    // Severity word sits close to the check id (not at the far edge) so the eye does not have to
    // travel; it still leaves room for the longest label ("critical") inside narrow terminals.
    this.severityColumn = Math.max(36, Math.min(options.caps.width - 10, 50));
  }

  public start(): void {
    if (this.started || this.stopped) {
      return;
    }
    this.started = true;

    try {
      if (this.caps.animate) {
        this.cursorHidden = true;
        this.output.write(`${HIDE_CURSOR}${this.header}`);
        this.timer = setInterval(() => {
          this.onSpinnerTick();
        }, SPINNER_INTERVAL_MS);
        if (typeof this.timer.unref === 'function') {
          this.timer.unref();
        }
      } else if (this.header.length > 0) {
        this.output.write(this.header);
      }
    } catch (error: unknown) {
      this.recordError(error);
    }
  }

  public handle(event: AuditProgressEvent): void {
    if (this.stopped) {
      return;
    }

    try {
      if (event.type === 'stage') {
        this.handleStageEvent(event);
      } else if (event.type === 'check-start') {
        this.handleCheckStart(event);
      } else {
        this.handleCheckDone(event);
      }
    } catch (error: unknown) {
      this.recordError(error);
    }
  }

  public stop(): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;

    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    try {
      if (this.caps.animate) {
        if (this.cursorHidden) {
          this.cursorHidden = false;
          this.output.write(SHOW_CURSOR);
        }
      } else {
        this.flushNonAnimatedOverflow();
      }
    } catch (error: unknown) {
      this.recordError(error);
    }
  }

  private handleStageEvent(event: Extract<AuditProgressEvent, { readonly type: 'stage' }>): void {
    const detail =
      event.detail !== undefined ? sanitizeSingleLineForTerminal(event.detail).trim() : '';
    const existing = this.stages.get(event.stage);
    const nextDetail = detail.length > 0 ? detail : (existing?.detail ?? '');

    this.stages.set(event.stage, {
      status: event.status,
      detail: nextDetail,
    });

    if (this.caps.animate) {
      this.renderAnimatedFrame();
      return;
    }

    if (event.status === 'start') {
      // Failures are listed as they happen, so the checks stage must be announced first or the
      // log reads backwards (failures before the step they belong to).
      if (event.stage === 'checks') {
        this.output.write(`${MARGIN}${this.painter.dim(`${STAGE_LABELS.checks}...`)}\n`);
      }
      return;
    }

    if (event.stage === 'checks') {
      this.flushNonAnimatedOverflow();
    }

    const line = this.formatStageLine(event.stage, {
      status: event.status,
      detail: nextDetail,
    });
    this.output.write(`${line}\n`);
  }

  private handleCheckStart(
    event: Extract<AuditProgressEvent, { readonly type: 'check-start' }>,
  ): void {
    if (event.total > this.checksTotal) {
      this.checksTotal = event.total;
    }

    if (!this.stages.has('checks')) {
      this.stages.set('checks', { status: 'start', detail: '' });
    }

    if (this.caps.animate) {
      this.renderAnimatedFrame();
    }
  }

  private handleCheckDone(
    event: Extract<AuditProgressEvent, { readonly type: 'check-done' }>,
  ): void {
    this.checksDone += 1;
    if (event.total > this.checksTotal) {
      this.checksTotal = event.total;
    }

    if (!this.stages.has('checks')) {
      this.stages.set('checks', { status: 'start', detail: '' });
    }

    const { result } = event;
    const isFailure = !result.passed && result.skipped !== true;

    if (isFailure) {
      this.totalFailures += 1;
      const entry: FailedCheckEntry = {
        id: sanitizeSingleLineForTerminal(result.id),
        severity: result.severity,
      };
      if (this.visibleFailures.length < MAX_VISIBLE_FAILURES) {
        this.visibleFailures.push(entry);
        if (!this.caps.animate) {
          this.output.write(`${this.formatFailureLine(entry)}\n`);
        }
      }
    }

    if (this.caps.animate) {
      this.renderAnimatedFrame();
    }
  }

  private onSpinnerTick(): void {
    if (this.stopped || !this.caps.animate) {
      return;
    }
    if (!this.hasRunningStage()) {
      return;
    }

    this.spinnerIndex = (this.spinnerIndex + 1) % this.symbols.spinner.length;

    try {
      this.renderAnimatedFrame();
    } catch (error: unknown) {
      this.recordError(error);
    }
  }

  private hasRunningStage(): boolean {
    for (const state of this.stages.values()) {
      if (state.status === 'start') {
        return true;
      }
    }
    return false;
  }

  private flushNonAnimatedOverflow(): void {
    if (this.overflowPrinted || this.totalFailures <= MAX_VISIBLE_FAILURES) {
      return;
    }
    this.overflowPrinted = true;
    const extra = this.totalFailures - MAX_VISIBLE_FAILURES;
    this.output.write(`${this.formatOverflowLine(extra)}\n`);
  }

  private buildAnimatedLines(): string[] {
    const lines: string[] = [];

    for (const stageId of STAGE_ORDER) {
      const state = this.stages.get(stageId);
      if (state === undefined) {
        continue;
      }

      lines.push(this.formatStageLine(stageId, state));

      if (stageId === 'checks' && this.visibleFailures.length > 0) {
        lines.push('');
        for (const failure of this.visibleFailures) {
          lines.push(this.formatFailureLine(failure));
        }
        if (this.totalFailures > MAX_VISIBLE_FAILURES) {
          lines.push(this.formatOverflowLine(this.totalFailures - MAX_VISIBLE_FAILURES));
        }
        lines.push('');
      }
    }

    return lines;
  }

  private renderAnimatedFrame(): void {
    const lines = this.buildAnimatedLines();
    if (lines.length === 0 && this.renderedLines === 0) {
      return;
    }

    let frame = '';
    if (this.renderedLines > 0) {
      frame += `${ESC}[${this.renderedLines}A\r`;
    }

    for (const line of lines) {
      frame += `${ERASE_LINE}${line}\n`;
    }

    if (lines.length < this.renderedLines) {
      const extraLines = this.renderedLines - lines.length;
      for (let i = 0; i < extraLines; i += 1) {
        frame += `${ERASE_LINE}\n`;
      }
      frame += `${ESC}[${extraLines}A`;
    }

    this.renderedLines = lines.length;
    this.output.write(frame);
  }

  private formatStageIcon(status: AuditStageStatus): string {
    switch (status) {
      case 'start': {
        const frame = this.symbols.spinner[this.spinnerIndex] ?? this.symbols.spinner[0] ?? '*';
        return this.painter.cyan(frame);
      }
      case 'done':
        return this.painter.green(this.symbols.done);
      case 'skipped':
        return this.painter.dim(this.symbols.skipped);
      case 'failed':
        return this.painter.red(this.symbols.failed);
    }
  }

  private formatStageLine(stageId: AuditStageId, state: StageState): string {
    const icon = this.formatStageIcon(state.status);
    const label = STAGE_LABELS[stageId];
    const left = `${MARGIN}${icon} ${label}`;

    let detail = state.detail;
    if (
      stageId === 'checks' &&
      this.checksTotal > 0 &&
      (state.status === 'start' || detail.length === 0)
    ) {
      detail = `${this.checksDone}/${this.checksTotal}`;
    }

    if (detail.length === 0) {
      return truncateVisible(left, this.caps.width, this.ellipsis);
    }

    const paddedLeft =
      visibleWidth(left) < this.detailColumn ? padEndVisible(left, this.detailColumn) : `${left}  `;
    const full = `${paddedLeft}${this.painter.dim(detail)}`;

    return truncateVisible(full, this.caps.width, this.ellipsis);
  }

  private formatFailureLine(entry: FailedCheckEntry): string {
    const prefix = `${FAILURE_INDENT}${this.painter.red(this.symbols.failed)} `;
    const prefixWidth = visibleWidth(prefix);
    const maxIdWidth = Math.max(8, this.severityColumn - prefixWidth - 2);
    const displayId = truncateVisible(entry.id, maxIdWidth, this.ellipsis);

    const left = `${prefix}${displayId}`;
    const paddedLeft =
      visibleWidth(left) < this.severityColumn
        ? padEndVisible(left, this.severityColumn)
        : `${left}  `;

    const full = `${paddedLeft}${colorSeverity(entry.severity, this.painter)}`;
    return truncateVisible(full, this.caps.width, this.ellipsis);
  }

  private formatOverflowLine(extraCount: number): string {
    const line = `${FAILURE_INDENT}${this.painter.dim(`+ ${extraCount} more`)}`;
    return truncateVisible(line, this.caps.width, this.ellipsis);
  }

  private recordError(error: unknown): void {
    if (this.errorReported) {
      return;
    }
    this.errorReported = true;
    this.onError?.(error instanceof Error ? error : new Error(String(error)));
  }
}
