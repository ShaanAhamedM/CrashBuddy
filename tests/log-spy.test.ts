import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { ServerLogSpy } from '../src/harness/log-spy.js';
import { findFreePort } from '../src/harness/port.js';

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

  it('rejects invalid maxLines values', () => {
    expect(() => new ServerLogSpy(0)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(-3)).toThrowError(RangeError);
    expect(() => new ServerLogSpy(1.5)).toThrowError(RangeError);
  });

  it('detects runtime crash indicators while ignoring benign lines', () => {
    const spy = new ServerLogSpy();
    spy.push('stdout', '▲ Next.js 16.4.6\n');
    spy.push('stderr', 'UnhandledPromiseRejection: boom\n');
    spy.push('stderr', 'TypeError: Cannot read properties of undefined\n');
    spy.push('stderr', 'ReferenceError: missingVar is not defined\n');
    spy.push('stderr', '\u001b[31mSyntaxError: Unexpected token\u001b[0m\n');
    spy.push('stderr', 'Custom Error: database down\n');
    spy.push('stderr', '    at POST (/app/api/feedback/route.ts:10:5)\n');
    spy.push('stdout', 'GET / 200 in 8ms\n');

    const indicators = spy.getCrashIndicators();
    expect(indicators.map((entry) => entry.line)).toEqual([
      'UnhandledPromiseRejection: boom',
      'TypeError: Cannot read properties of undefined',
      'ReferenceError: missingVar is not defined',
      '\u001b[31mSyntaxError: Unexpected token\u001b[0m',
      'Custom Error: database down',
      '    at POST (/app/api/feedback/route.ts:10:5)',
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
});

describe('findFreePort', () => {
  it('returns an available TCP port on 127.0.0.1 that can be bound', async () => {
    const port = await findFreePort('127.0.0.1');
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThanOrEqual(1);
    expect(port).toBeLessThanOrEqual(65535);

    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.close((closeError?: Error) => {
          if (closeError !== undefined) {
            reject(closeError);
            return;
          }
          resolve();
        });
      });
    });
  });
});
