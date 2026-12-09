import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderHeader } from '../src/ui/header.js';
import { LiveRenderer, type LiveOutput } from '../src/ui/live-renderer.js';
import { createPainter, type TerminalCapabilities } from '../src/ui/style.js';
import { stripAnsi, visibleWidth } from '../src/ui/text-layout.js';
import type { CheckResult, CheckSeverity } from '../src/types/check.js';

const ESC = '\u001b';

function makeCheckResult(
  id: string,
  overrides: Partial<CheckResult> = {},
): CheckResult {
  return {
    id,
    passed: false,
    severity: 'high',
    summary: 'Something broke',
    evidence: 'status 500',
    durationMs: 12,
    ...overrides,
  };
}

function createFakeOutput(): { output: LiveOutput; chunks: string[]; joined: () => string } {
  const chunks: string[] = [];
  return {
    output: {
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      },
    },
    chunks,
    joined: () => chunks.join(''),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('LiveRenderer (animated mode)', () => {
  const caps: TerminalCapabilities = {
    color: true,
    unicode: true,
    animate: true,
    width: 80,
  };

  it('hides cursor on start, advances spinner on timer, redraws in place, and restores cursor on stop', () => {
    vi.useFakeTimers();
    const fake = createFakeOutput();
    const painter = createPainter(caps);
    const header = renderHeader(
      { version: '0.1.0', targetInput: './app', detected: 'Next.js 15' },
      caps,
      painter,
    );

    const renderer = new LiveRenderer({ output: fake.output, caps, painter, header });
    renderer.start();

    expect(fake.chunks[0]).toContain(`${ESC}[?25l`);
    expect(fake.chunks[0]).toContain('crashbuddy');

    renderer.handle({ type: 'stage', stage: 'discovery', status: 'start' });
    const firstFrame = fake.chunks[fake.chunks.length - 1] ?? '';
    expect(firstFrame).toContain('⠋');
    expect(firstFrame).toContain('Reading your files');

    vi.advanceTimersByTime(80);
    const secondFrame = fake.chunks[fake.chunks.length - 1] ?? '';
    expect(secondFrame).toContain(`${ESC}[1A\r`);
    expect(secondFrame).toContain(`${ESC}[2K`);
    expect(secondFrame).toContain('⠙');

    renderer.handle({ type: 'stage', stage: 'discovery', status: 'done' });
    const doneFrame = fake.chunks[fake.chunks.length - 1] ?? '';
    expect(doneFrame).toContain('✔');

    renderer.stop();
    expect(fake.joined()).toContain(`${ESC}[?25h`);

    // Idempotent stop & events after stop ignored
    const countAfterStop = fake.chunks.length;
    renderer.stop();
    renderer.handle({ type: 'stage', stage: 'cleanup', status: 'done' });
    vi.advanceTimersByTime(400);
    expect(fake.chunks.length).toBe(countAfterStop);
  });

  it('caps visible failures at 8 and shows + N more while hiding passing and skipped checks', () => {
    vi.useFakeTimers();
    const fake = createFakeOutput();
    const painter = createPainter(caps);
    const renderer = new LiveRenderer({ output: fake.output, caps, painter, header: '' });

    renderer.start();
    renderer.handle({ type: 'stage', stage: 'checks', status: 'start' });

    renderer.handle({
      type: 'check-done',
      index: 1,
      total: 12,
      result: makeCheckResult('auth/passed-one', { passed: true }),
    });
    renderer.handle({
      type: 'check-done',
      index: 2,
      total: 12,
      result: makeCheckResult('browser/skipped-one', { passed: true, skipped: true }),
    });

    const severities: CheckSeverity[] = [
      'critical',
      'high',
      'medium',
      'low',
      'high',
      'medium',
      'low',
      'high',
      'medium',
      'low',
    ];
    for (let i = 0; i < 10; i += 1) {
      renderer.handle({
        type: 'check-done',
        index: i + 3,
        total: 12,
        result: makeCheckResult(`chaos/fail-${i + 1}`, {
          passed: false,
          severity: severities[i] ?? 'medium',
        }),
      });
    }

    const lastFrame = stripAnsi(fake.chunks[fake.chunks.length - 1] ?? '');
    expect(lastFrame).toContain('12/12');
    expect(lastFrame).not.toContain('auth/passed-one');
    expect(lastFrame).not.toContain('browser/skipped-one');
    expect(lastFrame).toContain('chaos/fail-1');
    expect(lastFrame).toContain('chaos/fail-8');
    expect(lastFrame).not.toContain('chaos/fail-9');
    expect(lastFrame).toContain('+ 2 more');

    for (const line of lastFrame.split('\n')) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(caps.width);
    }

    renderer.stop();
  });

  it('sanitizes hostile escape sequences in check ids and stage details', () => {
    vi.useFakeTimers();
    const fake = createFakeOutput();
    const painter = createPainter(caps);
    const renderer = new LiveRenderer({ output: fake.output, caps, painter, header: '' });

    renderer.start();
    renderer.handle({
      type: 'stage',
      stage: 'server',
      status: 'done',
      detail: `http://localhost:3000${ESC}[2J`,
    });
    renderer.handle({
      type: 'check-done',
      index: 1,
      total: 1,
      result: makeCheckResult(`chaos/evil${ESC}[2J`, {
        passed: false,
        summary: `boom ${ESC}[31mred`,
      }),
    });

    const output = fake.joined();
    expect(output).not.toContain(`${ESC}[2J`);
    expect(output).toContain('\\u{1b}[2J');

    renderer.stop();
  });

  it('never throws even when output.write throws', () => {
    const throwingOutput: LiveOutput = {
      write(): void {
        throw new Error('broken pipe');
      },
    };
    const painter = createPainter(caps);
    const renderer = new LiveRenderer({ output: throwingOutput, caps, painter, header: 'hdr\n' });

    expect(() => renderer.start()).not.toThrow();
    expect(() =>
      renderer.handle({ type: 'stage', stage: 'discovery', status: 'done' }),
    ).not.toThrow();
    expect(() => renderer.stop()).not.toThrow();
  });
});

describe('LiveRenderer (non-animated, no-color, ASCII mode)', () => {
  const caps: TerminalCapabilities = {
    color: false,
    unicode: false,
    animate: false,
    width: 60,
  };

  it('emits append-only plain ASCII with zero ESC characters and zero non-ASCII characters', () => {
    const fake = createFakeOutput();
    const painter = createPainter(caps);
    const header = renderHeader(
      { version: '0.1.0', targetInput: './app', detected: 'Next.js 15' },
      caps,
      painter,
    );

    const renderer = new LiveRenderer({ output: fake.output, caps, painter, header });
    renderer.start();
    renderer.handle({ type: 'stage', stage: 'discovery', status: 'start' });
    renderer.handle({ type: 'stage', stage: 'discovery', status: 'done' });
    renderer.handle({
      type: 'stage',
      stage: 'server',
      status: 'done',
      detail: 'http://localhost:3000',
    });
    renderer.handle({ type: 'stage', stage: 'checks', status: 'start' });

    for (let i = 0; i < 10; i += 1) {
      renderer.handle({
        type: 'check-done',
        index: i + 1,
        total: 10,
        result: makeCheckResult(`chaos/fail-${i + 1}`, { passed: false, severity: 'high' }),
      });
    }

    renderer.handle({ type: 'stage', stage: 'checks', status: 'done' });
    renderer.handle({ type: 'stage', stage: 'cleanup', status: 'skipped', detail: 'no server' });
    renderer.stop();

    const all = fake.joined();
    expect(all).not.toContain(ESC);
    expect(all).not.toMatch(/[^\x20-\x7e\n]/);
    expect(all).toContain('+ Reading your files');
    expect(all).toContain('+ Starting your app');
    expect(all).toContain('x chaos/fail-1');
    expect(all).toContain('x chaos/fail-8');
    expect(all).not.toContain('x chaos/fail-9');
    expect(all).toContain('+ 2 more');
    expect(all).toContain('- Cleaning up');

    for (const line of all.split('\n')) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(caps.width);
    }
  });
});

describe('LiveRenderer review fixes', () => {
  const plainCaps: TerminalCapabilities = {
    color: false,
    unicode: false,
    animate: false,
    width: 80,
  };

  function runPlainSession(): string {
    const fake = createFakeOutput();
    const renderer = new LiveRenderer({
      output: fake.output,
      caps: plainCaps,
      painter: createPainter(plainCaps),
      header: '',
    });
    renderer.start();
    renderer.handle({ type: 'stage', stage: 'checks', status: 'start' });
    renderer.handle({ type: 'check-start', id: 'chaos/a', name: 'A', index: 1, total: 3 });
    renderer.handle({
      type: 'check-done',
      index: 1,
      total: 3,
      result: makeCheckResult('chaos/a'),
    });
    renderer.handle({
      type: 'check-done',
      index: 2,
      total: 3,
      result: makeCheckResult('config/b', { passed: true, severity: 'info' }),
    });
    renderer.handle({ type: 'stage', stage: 'checks', status: 'done' });
    renderer.stop();
    return fake.joined();
  }

  it('announces the checks stage before listing failures, then closes it with the count', () => {
    const lines = runPlainSession().split('\n');
    const startIndex = lines.findIndex((line) => line.includes('Running checks...'));
    const failureIndex = lines.findIndex((line) => line.includes('chaos/a'));
    const doneIndex = lines.findIndex((line) => line.includes('+ Running checks'));

    expect(startIndex).toBeGreaterThanOrEqual(0);
    expect(failureIndex).toBeGreaterThan(startIndex);
    expect(doneIndex).toBeGreaterThan(failureIndex);
    expect(lines[doneIndex]).toContain('2/3');
  });

  it('keeps the severity word close to the check id', () => {
    const failureLine =
      runPlainSession()
        .split('\n')
        .find((line) => line.includes('chaos/a')) ?? '';
    const severityOffset = failureLine.indexOf('high');
    expect(severityOffset).toBeGreaterThan(0);
    expect(severityOffset).toBeLessThanOrEqual(50);
  });

  it('reports the first output error once through onError and never throws', () => {
    const errors: Error[] = [];
    const renderer = new LiveRenderer({
      output: {
        write(): boolean {
          throw new Error('EPIPE: closed pipe');
        },
      },
      caps: plainCaps,
      painter: createPainter(plainCaps),
      header: 'header',
      onError: (error) => errors.push(error),
    });

    expect(() => {
      renderer.start();
      renderer.handle({ type: 'stage', stage: 'discovery', status: 'done', detail: 'x' });
      renderer.handle({ type: 'stage', stage: 'cleanup', status: 'done' });
      renderer.stop();
    }).not.toThrow();

    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('EPIPE');
  });
});
