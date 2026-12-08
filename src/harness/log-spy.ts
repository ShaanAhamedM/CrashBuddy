import { StringDecoder } from 'node:string_decoder';

export type LogStream = 'stdout' | 'stderr';

export interface ServerLogEntry {
  readonly timestamp: string;
  readonly stream: LogStream;
  readonly line: string;
}

export const DEFAULT_MAX_LOG_LINES = 2000;
export const DEFAULT_MAX_LINE_LENGTH = 16 * 1024;

const TRUNCATION_SUFFIX = '... [truncated]';

const ESC = '\u001b';
const BEL = '\u0007';
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);

const CRASH_INDICATOR_RE =
  /UnhandledPromiseRejection|unhandledRejection|uncaughtException|ERR_UNHANDLED_REJECTION|FATAL ERROR|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b|\bError:|^\s+at\s+(?:.+:\d+:\d+\)?$|\S+\s+\((?:<anonymous>|native)\)$)/;

/**
 * Strict "the process really died or is dying" markers. Unlike CRASH_INDICATOR_RE this ignores ordinary
 * `Error:` lines and stack frames, because an app that handles a failure and logs it is behaving correctly.
 * `Node.js vNN` is the banner Node prints after a fatal uncaught exception.
 */
const FATAL_CRASH_INDICATOR_RE =
  /UnhandledPromiseRejection|unhandledRejection|uncaughtException|ERR_UNHANDLED_REJECTION|ERR_UNHANDLED_ERROR|Unhandled 'error' event|FATAL ERROR|JavaScript heap out of memory|ERR_WORKER_OUT_OF_MEMORY|^Node\.js v\d+\./;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Bounded in-memory ring buffer capturing timestamped stdout and stderr lines
 * from a running Next.js server without growing unbounded under load.
 * Both entry count and per-line length are strictly capped.
 */
export class ServerLogSpy {
  private readonly maxLines: number;
  private readonly maxLineLength: number;
  private readonly entries: Array<ServerLogEntry | undefined>;
  private head = 0;
  private count = 0;
  private totalLinesSeen = 0;

  private readonly pending: Record<LogStream, string> = {
    stdout: '',
    stderr: '',
  };

  private readonly pendingTruncated: Record<LogStream, boolean> = {
    stdout: false,
    stderr: false,
  };

  private readonly decoders: Record<LogStream, StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };

  public constructor(
    maxLines: number = DEFAULT_MAX_LOG_LINES,
    maxLineLength: number = DEFAULT_MAX_LINE_LENGTH,
  ) {
    if (!Number.isSafeInteger(maxLines) || maxLines < 1) {
      throw new RangeError(`maxLines must be a positive integer, received ${String(maxLines)}.`);
    }
    if (!Number.isSafeInteger(maxLineLength) || maxLineLength < 1) {
      throw new RangeError(
        `maxLineLength must be a positive integer, received ${String(maxLineLength)}.`,
      );
    }
    this.maxLines = maxLines;
    this.maxLineLength = maxLineLength;
    this.entries = new Array<ServerLogEntry | undefined>(maxLines);
  }

  /** Appends a raw stdout/stderr chunk and splits complete lines into the ring buffer. */
  public push(stream: LogStream, chunk: string | Buffer): void {
    let decoded: string;
    if (typeof chunk === 'string') {
      // Flush any incomplete trailing UTF-8 bytes from prior Buffer chunks first so they
      // cannot leak out of order into a later Buffer chunk.
      const pendingBytes = this.decoders[stream].end();
      decoded = pendingBytes.length > 0 ? pendingBytes + chunk : chunk;
    } else {
      decoded = this.decoders[stream].write(chunk);
    }

    if (decoded.length === 0) {
      return;
    }

    this.consumeText(stream, decoded);
  }

  /** Flushes any remaining decoder bytes and partial buffered lines into the ring buffer. */
  public flush(stream?: LogStream): void {
    const targets: readonly LogStream[] = stream !== undefined ? [stream] : ['stdout', 'stderr'];
    for (const target of targets) {
      const remainder = this.decoders[target].end();
      if (remainder.length > 0) {
        this.consumeText(target, remainder);
      }

      if (this.pending[target].length > 0 || this.pendingTruncated[target]) {
        const line = this.finalizePending(target);
        if (line.length > 0) {
          this.appendLine(target, line);
        }
      }
    }
  }

  /**
   * Returns a monotonically increasing total-lines-seen cursor that stays accurate
   * across ring-buffer wraparound and buffer clears.
   */
  public getCursor(): number {
    return this.totalLinesSeen;
  }

  /** Returns all retained log entries appended strictly after `cursor`, in chronological order. */
  public getLinesSince(cursor: number): readonly ServerLogEntry[] {
    if (this.count === 0 || Number.isNaN(cursor) || cursor >= this.totalLinesSeen) {
      return [];
    }
    const oldestSeq = this.totalLinesSeen - this.count + 1;
    const skip = cursor < oldestSeq ? 0 : Math.floor(cursor) - oldestSeq + 1;
    const start = this.count < this.maxLines ? 0 : this.head;
    const result: ServerLogEntry[] = [];
    for (let i = skip; i < this.count; i += 1) {
      const idx = (start + i) % this.maxLines;
      const entry = this.entries[idx];
      if (entry !== undefined) {
        result.push(entry);
      }
    }
    return result;
  }

  /** Returns retained crash-indicator log entries appended strictly after `cursor`. */
  public getCrashIndicatorsSince(cursor: number): readonly ServerLogEntry[] {
    return this.getLinesSince(cursor).filter((entry) =>
      CRASH_INDICATOR_RE.test(stripAnsi(entry.line)),
    );
  }

  /**
   * Returns retained entries appended strictly after `cursor` that show a real process crash
   * (uncaught exception, unhandled rejection, V8 fatal error). Handled, logged errors do not match.
   */
  public getFatalCrashIndicatorsSince(cursor: number): readonly ServerLogEntry[] {
    return this.getLinesSince(cursor).filter((entry) =>
      FATAL_CRASH_INDICATOR_RE.test(stripAnsi(entry.line)),
    );
  }

  /** Returns all captured log entries in chronological order. */
  public getLines(): readonly ServerLogEntry[] {
    return this.getLinesSince(0);
  }

  /** Returns all captured stderr entries in chronological order. */
  public getStderr(): readonly ServerLogEntry[] {
    return this.getLines().filter((entry) => entry.stream === 'stderr');
  }

  /** Returns log entries matching runtime error or stack-trace crash indicators. */
  public getCrashIndicators(): readonly ServerLogEntry[] {
    return this.getCrashIndicatorsSince(0);
  }

  /** Clears all captured log entries and partial stream buffers while preserving monotonic cursors. */
  public clear(): void {
    this.entries.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.pending.stdout = '';
    this.pending.stderr = '';
    this.pendingTruncated.stdout = false;
    this.pendingTruncated.stderr = false;
    this.decoders.stdout = new StringDecoder('utf8');
    this.decoders.stderr = new StringDecoder('utf8');
  }

  private consumeText(stream: LogStream, text: string): void {
    let start = 0;
    for (;;) {
      const newlineIdx = text.indexOf('\n', start);
      if (newlineIdx === -1) {
        this.appendToPending(stream, text.slice(start));
        return;
      }

      this.appendToPending(stream, text.slice(start, newlineIdx));
      const line = this.finalizePending(stream);
      this.appendLine(stream, line);
      start = newlineIdx + 1;
    }
  }

  private appendToPending(stream: LogStream, segment: string): void {
    if (segment.length === 0 || this.pendingTruncated[stream]) {
      return;
    }

    // Reserve one extra character slot so a trailing '\r' in a split '\r\n' at the
    // exact maxLineLength boundary does not falsely trigger truncation.
    const bufferLimit = this.maxLineLength + 1;
    const remaining = bufferLimit - this.pending[stream].length;
    if (segment.length <= remaining) {
      this.pending[stream] += segment;
      return;
    }

    this.pending[stream] += segment.slice(0, remaining);
    this.pendingTruncated[stream] = true;
  }

  private finalizePending(stream: LogStream): string {
    const raw = this.pending[stream];
    const wasTruncated = this.pendingTruncated[stream];
    this.pending[stream] = '';
    this.pendingTruncated[stream] = false;

    if (!wasTruncated) {
      const normalized = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (normalized.length <= this.maxLineLength) {
        return normalized;
      }
      return this.formatTruncated(normalized);
    }

    return this.formatTruncated(raw);
  }

  private formatTruncated(text: string): string {
    if (this.maxLineLength <= TRUNCATION_SUFFIX.length) {
      return text.slice(0, this.maxLineLength);
    }
    const prefixLength = this.maxLineLength - TRUNCATION_SUFFIX.length;
    return `${text.slice(0, prefixLength)}${TRUNCATION_SUFFIX}`;
  }

  private appendLine(stream: LogStream, line: string): void {
    const entry: ServerLogEntry = {
      timestamp: new Date().toISOString(),
      stream,
      line,
    };
    this.entries[this.head] = entry;
    this.head = (this.head + 1) % this.maxLines;
    this.totalLinesSeen += 1;
    if (this.count < this.maxLines) {
      this.count += 1;
    }
  }
}
