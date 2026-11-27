import { StringDecoder } from 'node:string_decoder';

export type LogStream = 'stdout' | 'stderr';

export interface ServerLogEntry {
  readonly timestamp: string;
  readonly stream: LogStream;
  readonly line: string;
}

export const DEFAULT_MAX_LOG_LINES = 2000;
const MAX_PENDING_CHARS = 64 * 1024;

const ESC = '\u001b';
const BEL = '\u0007';
const ANSI_ESCAPE_RE = new RegExp(
  `${ESC}\\[[0-?]*[ -/]*[@-~]|${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);

const CRASH_INDICATOR_RE =
  /UnhandledPromiseRejection|unhandledRejection|\b(?:TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError|AggregateError)\b|\bError:|^\s*at\s+\S+/;

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

/**
 * Bounded in-memory ring buffer capturing timestamped stdout and stderr lines
 * from a running Next.js server without growing unbounded under load.
 */
export class ServerLogSpy {
  private readonly maxLines: number;
  private readonly entries: Array<ServerLogEntry | undefined>;
  private head = 0;
  private count = 0;

  private readonly pending: Record<LogStream, string> = {
    stdout: '',
    stderr: '',
  };

  private readonly decoders: Record<LogStream, StringDecoder> = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };

  public constructor(maxLines: number = DEFAULT_MAX_LOG_LINES) {
    if (!Number.isInteger(maxLines) || maxLines < 1) {
      throw new RangeError(`maxLines must be a positive integer, received ${String(maxLines)}.`);
    }
    this.maxLines = maxLines;
    this.entries = new Array<ServerLogEntry | undefined>(maxLines);
  }

  /** Appends a raw stdout/stderr chunk and splits complete lines into the ring buffer. */
  public push(stream: LogStream, chunk: string | Buffer): void {
    const decoded = typeof chunk === 'string' ? chunk : this.decoders[stream].write(chunk);
    if (decoded.length === 0) {
      return;
    }

    const combined = this.pending[stream] + decoded;
    const parts = combined.split('\n');
    const trailing = parts.pop() ?? '';

    for (const part of parts) {
      const normalized = part.endsWith('\r') ? part.slice(0, -1) : part;
      this.appendLine(stream, normalized);
    }

    if (trailing.length > MAX_PENDING_CHARS) {
      const normalized = trailing.endsWith('\r') ? trailing.slice(0, -1) : trailing;
      this.appendLine(stream, normalized);
      this.pending[stream] = '';
    } else {
      this.pending[stream] = trailing;
    }
  }

  /** Flushes any remaining decoder bytes and partial buffered lines into the ring buffer. */
  public flush(stream?: LogStream): void {
    const targets: readonly LogStream[] = stream !== undefined ? [stream] : ['stdout', 'stderr'];
    for (const target of targets) {
      const remainder = this.decoders[target].end();
      const combined = this.pending[target] + remainder;
      this.pending[target] = '';
      if (combined.length > 0) {
        for (const part of combined.split('\n')) {
          const normalized = part.endsWith('\r') ? part.slice(0, -1) : part;
          if (normalized.length > 0) {
            this.appendLine(target, normalized);
          }
        }
      }
    }
  }

  /** Returns all captured log entries in chronological order. */
  public getLines(): readonly ServerLogEntry[] {
    const result: ServerLogEntry[] = [];
    const start = this.count < this.maxLines ? 0 : this.head;
    for (let i = 0; i < this.count; i += 1) {
      const idx = (start + i) % this.maxLines;
      const entry = this.entries[idx];
      if (entry !== undefined) {
        result.push(entry);
      }
    }
    return result;
  }

  /** Returns all captured stderr entries in chronological order. */
  public getStderr(): readonly ServerLogEntry[] {
    return this.getLines().filter((entry) => entry.stream === 'stderr');
  }

  /** Returns log entries matching runtime error or stack-trace crash indicators. */
  public getCrashIndicators(): readonly ServerLogEntry[] {
    return this.getLines().filter((entry) => CRASH_INDICATOR_RE.test(stripAnsi(entry.line)));
  }

  /** Clears all captured log entries and partial stream buffers. */
  public clear(): void {
    this.entries.fill(undefined);
    this.head = 0;
    this.count = 0;
    this.pending.stdout = '';
    this.pending.stderr = '';
    this.decoders.stdout = new StringDecoder('utf8');
    this.decoders.stderr = new StringDecoder('utf8');
  }

  private appendLine(stream: LogStream, line: string): void {
    const entry: ServerLogEntry = {
      timestamp: new Date().toISOString(),
      stream,
      line,
    };
    this.entries[this.head] = entry;
    this.head = (this.head + 1) % this.maxLines;
    if (this.count < this.maxLines) {
      this.count += 1;
    }
  }
}
