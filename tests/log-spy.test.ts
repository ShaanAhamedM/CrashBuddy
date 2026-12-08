import { describe, expect, it } from 'vitest';
import { ServerLogSpy } from '../src/harness/log-spy.js';

describe('ServerLogSpy', () => {
  it('captures timestamped stdout and stderr lines and filters stderr', () => {
    const spy = new ServerLogSpy();
    spy.push('stdout', 'Ready in 120ms\n');
    spy.push('stderr', 'Warning: experimental flag enabled\n');
    spy.push('stdout', 'Listening on http://127.0.0.1:4123\n');

    const all = spy.getLines();
    expect(all).toHaveLength(3);
    expect(all[0]?.stream).toBe('stdout');
    expect(all[0]?.line).toBe('Ready in 120ms');
    expect(all[0]?.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const stderr = spy.getStderr();
    expect(stderr).toHaveLength(1);
    expect(stderr[0]?.line).toBe('Warning: experimental flag enabled');
  });

  it('reassembles partial chunks across multiple push calls per stream and flushes trailing output', () => {
    const spy = new ServerLogSpy();
    spy.push('stdout', Buffer.from('first-'));
    spy.push('stderr', 'err-part1 ');
    spy.push('stdout', 'half\r\nsecond');
    spy.push('stderr', 'err-part2\n');

    expect(spy.getLines().map((entry) => `${entry.stream}:${entry.line}`)).toEqual([
      'stdout:first-half',
      'stderr:err-part1 err-part2',
    ]);

    spy.flush();
    expect(spy.getLines().map((entry) => `${entry.stream}:${entry.line}`)).toEqual([
      'stdout:first-half',
      'stderr:err-part1 err-part2',
      'stdout:second',
    ]);
  });

  it('reassembles multi-byte UTF-8 sequences split across Buffer chunks without corrupting mixed string pushes', () => {
    const spy = new ServerLogSpy();
    const emoji = Buffer.from('rocket 🚀 done\n', 'utf8');
    // Split right inside the 4-byte UTF-8 sequence for 🚀.
    const splitAt = emoji.indexOf(0xf0) + 2;
    spy.push('stdout', emoji.subarray(0, splitAt));
    spy.push('stdout', emoji.subarray(splitAt));

    // Incomplete UTF-8 bytes followed by a string chunk must flush immediately instead of
    // leaking out of order into a later Buffer chunk.
    spy.push('stderr', Buffer.from([0xf0, 0x9f]));
    spy.push('stderr', 'string-in-between\n');
    spy.push('stderr', Buffer.from('clean-buffer\n', 'utf8'));

    expect(spy.getLines().map((e) => `${e.stream}:${e.line}`)).toEqual([
      'stdout:rocket 🚀 done',
      'stderr:\uFFFDstring-in-between',
      'stderr:clean-buffer',
    ]);
  });

  it('handles split CRLF across chunk boundaries and maxLineLength boundaries without spurious empty lines', () => {
    const spy = new ServerLogSpy(10, 30);

    // Exact boundary CRLF split: 30 chars + '\r' in chunk 1, '\n' in chunk 2.
    spy.push('stdout', `${'a'.repeat(30)}\r`);
    spy.push('stdout', '\nnext\n');

    // Overflowed line ending with CRLF split across chunks must emit one truncated line and no empty line.
    spy.push('stdout', `${'b'.repeat(80)}\r`);
    spy.push('stdout', '\nafter-long\n');

    const lines = spy.getLines().map((entry) => entry.line);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('a'.repeat(30));
    expect(lines[1]).toBe('next');
    expect(lines[2]?.length).toBeLessThanOrEqual(30);
    expect(lines[2]).toContain('... [truncated]');
    expect(lines[3]).toBe('after-long');
  });

  it('bounds single-line memory even for huge chunks and does not evict prior ring buffer entries', () => {
    const spy = new ServerLogSpy(4, 64);
    spy.push('stderr', 'TypeError: important earlier error\n');
    spy.push('stdout', `${'x'.repeat(200_000)}\n`);
    spy.push('stdout', 'y'.repeat(200_000));
    spy.flush();

    const lines = spy.getLines();
    expect(lines).toHaveLength(3);
    expect(lines[0]?.line).toBe('TypeError: important earlier error');
    expect(lines[1]?.line.length).toBe(64);
    expect(lines[1]?.line.endsWith('... [truncated]')).toBe(true);
    expect(lines[2]?.line.length).toBe(64);
    expect(lines[2]?.line.endsWith('... [truncated]')).toBe(true);
  });

  it('enforces the ring buffer cap and keeps only the most recent lines in order', () => {
    const spy = new ServerLogSpy(4);
    for (let i = 0; i < 10; i += 1) {
      spy.push('stdout', `line-${i}\n`);
    }

    expect(spy.getLines().map((entry) => entry.line)).toEqual([
      'line-6',
      'line-7',
      'line-8',
      'line-9',
    ]);
  });

  it('rejects invalid maxLines and maxLineLength values', () => {
    expect(() => new ServerLogSpy(0)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(-3)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(1.5)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(10, 0)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(10, -1)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(10, 2.5)).toThrowError(RangeError);
  });

  it('detects runtime crash indicators while ignoring benign lines that start with "at"', () => {
    const spy = new ServerLogSpy();
    spy.push('stdout', '▲ Next.js 16.4.6\n');
    spy.push('stdout', '  at http://127.0.0.1:3000\n');
    spy.push('stdout', 'at startup completed cleanly\n');
    spy.push('stderr', 'UnhandledPromiseRejection: boom\n');
    spy.push('stderr', 'uncaughtException: fatal crash\n');
    spy.push('stderr', 'TypeError: Cannot read properties of undefined\n');
    spy.push('stderr', 'ReferenceError: missingVar is not defined\n');
    spy.push('stderr', '\u001b[31mSyntaxError: Unexpected token\u001b[0m\n');
    spy.push('stderr', 'Custom Error: database down\n');
    spy.push('stderr', '    at POST (/app/api/feedback/route.ts:10:5)\n');
    spy.push('stderr', '    at /app/server.js:42:9\n');
    spy.push('stderr', '    at Array.forEach (<anonymous>)\n');
    spy.push('stdout', 'GET / 200 in 8ms\n');

    const indicators = spy.getCrashIndicators();
    expect(indicators.map((entry) => entry.line)).toEqual([
      'UnhandledPromiseRejection: boom',
      'uncaughtException: fatal crash',
      'TypeError: Cannot read properties of undefined',
      'ReferenceError: missingVar is not defined',
      '\u001b[31mSyntaxError: Unexpected token\u001b[0m',
      'Custom Error: database down',
      '    at POST (/app/api/feedback/route.ts:10:5)',
      '    at /app/server.js:42:9',
      '    at Array.forEach (<anonymous>)',
    ]);
  });

  it('treats only real process crashes as fatal, not handled errors that an app logs', () => {
    const spy = new ServerLogSpy();
    // Handled and logged: correct behaviour, must not count.
    spy.push('stderr', 'Error: upstream billing API returned 503\n');
    spy.push('stderr', '    at fetchInvoices (/app/lib/billing.ts:12:9)\n');
    spy.push('stderr', 'TypeError: fetch failed\n');
    spy.push('stdout', 'GET /api/invoices 200 in 1200ms\n');
    expect(spy.getFatalCrashIndicatorsSince(0)).toEqual([]);
    expect(spy.getCrashIndicatorsSince(0).length).toBe(3);

    const cursor = spy.getCursor();
    // Real crashes: each of these must count.
    spy.push('stderr', '⨯ uncaughtException: Error: boom\n');
    spy.push('stderr', '⨯ unhandledRejection: TypeError: nope\n');
    spy.push('stderr', 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n');
    spy.push('stderr', "node:events:497\n      throw er; // Unhandled 'error' event\n");
    spy.push('stderr', 'Node.js v22.4.0\n');
    expect(spy.getFatalCrashIndicatorsSince(cursor).map((entry) => entry.line)).toEqual([
      '⨯ uncaughtException: Error: boom',
      '⨯ unhandledRejection: TypeError: nope',
      'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory',
      "      throw er; // Unhandled 'error' event",
      'Node.js v22.4.0',
    ]);
  });

  it('clears all buffered entries and pending chunks', () => {
    const spy = new ServerLogSpy();
    spy.push('stdout', 'partial-line');
    spy.push('stderr', 'error-line\n');
    spy.clear();
    spy.flush();

    expect(spy.getLines()).toEqual([]);
    expect(spy.getStderr()).toEqual([]);
  });

  it('tracks monotonic cursors and returns new lines/crashes accurately across ring-buffer wraparound and clear', () => {
    const spy = new ServerLogSpy(4);
    expect(spy.getCursor()).toBe(0);
    expect(spy.getLinesSince(0)).toEqual([]);
    expect(spy.getCrashIndicatorsSince(0)).toEqual([]);

    // Fill the ring buffer past capacity with saturated crash lines so length stays stuck at 4.
    for (let i = 0; i < 6; i += 1) {
      spy.push('stderr', `TypeError: early crash ${i}\n`);
    }
    expect(spy.getLines()).toHaveLength(4);
    expect(spy.getCrashIndicators()).toHaveLength(4);

    const saturatedCursor = spy.getCursor();
    expect(saturatedCursor).toBe(6);
    expect(spy.getLinesSince(saturatedCursor)).toEqual([]);
    expect(spy.getCrashIndicatorsSince(saturatedCursor)).toEqual([]);

    // Push a benign line and a new crash line while wrapped: buffer length stays 4,
    // yet cursor queries must return ONLY the newly added entries.
    spy.push('stdout', 'GET /api/health 200\n');
    spy.push('stderr', 'ReferenceError: post-wrap crash\n');
    expect(spy.getLines()).toHaveLength(4);
    expect(spy.getCursor()).toBe(8);
    expect(spy.getLinesSince(saturatedCursor).map((entry) => entry.line)).toEqual([
      'GET /api/health 200',
      'ReferenceError: post-wrap crash',
    ]);
    expect(spy.getCrashIndicatorsSince(saturatedCursor).map((entry) => entry.line)).toEqual([
      'ReferenceError: post-wrap crash',
    ]);

    // When more than maxLines arrive after a cursor, return all currently retained entries.
    const olderCursor = spy.getCursor();
    for (let i = 0; i < 7; i += 1) {
      spy.push('stderr', i === 5 ? 'SyntaxError: retained after full wrap\n' : `info-${i}\n`);
    }
    expect(spy.getLinesSince(olderCursor).map((entry) => entry.line)).toEqual([
      'info-3',
      'info-4',
      'SyntaxError: retained after full wrap',
      'info-6',
    ]);
    expect(spy.getCrashIndicatorsSince(olderCursor).map((entry) => entry.line)).toEqual([
      'SyntaxError: retained after full wrap',
    ]);

    // Edge cursors: negative returns all retained; NaN or future cursor returns empty.
    expect(spy.getLinesSince(-5)).toHaveLength(4);
    expect(spy.getLinesSince(Number.NaN)).toEqual([]);
    expect(spy.getLinesSince(spy.getCursor() + 10)).toEqual([]);

    // Monotonicity across clear(): cursor captured before clear still sees post-clear lines.
    const preClearCursor = spy.getCursor();
    spy.clear();
    expect(spy.getCursor()).toBe(preClearCursor);
    expect(spy.getLinesSince(preClearCursor)).toEqual([]);
    spy.push('stderr', 'TypeError: after clear\n');
    expect(spy.getCrashIndicatorsSince(preClearCursor).map((entry) => entry.line)).toEqual([
      'TypeError: after clear',
    ]);
  });
});
