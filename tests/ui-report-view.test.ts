import { describe, expect, it } from 'vitest';
import { buildScoreSummary, type ScoreSummary } from '../src/core/score-summary.js';
import type { CheckResult } from '../src/types/check.js';
import { renderReport } from '../src/ui/report-view.js';
import { createPainter, type TerminalCapabilities } from '../src/ui/style.js';
import { stripAnsi, visibleWidth } from '../src/ui/text-layout.js';
import type { ReportViewModel } from '../src/ui/view-model.js';

const ESC = '\u001b';

function makeResult(id: string, overrides: Partial<CheckResult> = {}): CheckResult {
  return {
    id,
    passed: true,
    severity: 'high',
    summary: `Result for ${id}`,
    evidence: 'ok',
    durationMs: 10,
    ...overrides,
  };
}

function makeModel(
  results: readonly CheckResult[],
  overrides: Partial<ReportViewModel> = {},
): ReportViewModel {
  return {
    version: '0.1.0',
    targetInput: './my-shop',
    detected: 'Next.js 15 (app router), 12 pages, 8 API routes',
    results,
    summary: buildScoreSummary(results),
    durationMs: 1234,
    savedFiles: [],
    ...overrides,
  };
}

describe('renderReport', () => {
  const richCaps: TerminalCapabilities = {
    color: true,
    unicode: true,
    animate: false,
    width: 80,
  };

  it('renders zero findings calmly, with a skipped-checks caveat when checks were skipped', () => {
    const results = [
      makeResult('auth/a', { passed: true }),
      makeResult('browser/b', { passed: true, skipped: true, summary: '--no-browser' }),
    ];
    const model = makeModel(results);
    const out = renderReport(model, richCaps, createPainter(richCaps));
    const plain = stripAnsi(out);

    expect(plain).toContain('100 / 100   SHIP READY');
    expect(plain).toContain('1 of 2 checks ran  ·  1 skipped (browser)');
    expect(plain).toContain('No issues found.');
    expect(plain).toContain('Skipped checks were not tested');
    expect(plain).not.toContain('Fix first');
  });

  it('renders many findings capped at 5 with overflow hint, target, and first sentence of fixHint', () => {
    const results: CheckResult[] = [];
    for (let i = 0; i < 8; i += 1) {
      results.push(
        makeResult(`chaos/issue-${i + 1}`, {
          passed: false,
          severity: i === 0 ? 'critical' : i < 3 ? 'high' : 'medium',
          summary: `Issue number ${i + 1} leaked internal state`,
          affectedTarget: `/api/route-${i + 1}`,
          fixHint: `Catch the error on route ${i + 1} and return a 400. Second sentence should not appear.`,
        }),
      );
    }

    const model = makeModel(results, {
      cageTelemetry: {
        memoryLimitMb: 512,
        sampleCount: 15,
        peakHeapMb: 128.4,
        maxEventLoopP99Ms: 14.2,
        fsWriteViolationCount: 0,
        outboundCallCount: 4,
      },
      savedFiles: [
        { label: 'dossier', path: './fixes.md' },
        { label: 'json', path: './report.json' },
      ],
    });

    const out = renderReport(model, richCaps, createPainter(richCaps));
    const plain = stripAnsi(out);

    expect(plain).toContain('Fix first');
    expect(plain).toContain('1  critical');
    expect(plain).toContain('Issue number 1 leaked internal state');
    expect(plain).toContain('/api/route-1');
    expect(plain).toContain('Catch the error on route 1 and return a 400.');
    expect(plain).not.toContain('Second sentence should not appear.');
    expect(plain).toContain('Issue number 5 leaked internal state');
    expect(plain).not.toContain('Issue number 6 leaked internal state');
    expect(plain).toContain('+ 3 more in the full report (--dossier fixes.md)');
    expect(plain).toContain('Cage  peak heap 128.4 MB / 512 MB  ·  event loop p99 14.2 ms');
    expect(plain).toContain('Saved  dossier  ./fixes.md');
    expect(plain).toContain('Saved  json     ./report.json');
  });

  it('renders n/a for all null areas and names up to 3 skipped groups, then how many more', () => {
    const skippedResults = [
      makeResult('auth/s1', { passed: true, skipped: true, summary: 'reason one' }),
      makeResult('chaos/s2', { passed: true, skipped: true, summary: 'reason two' }),
      makeResult('cage/s3', { passed: true, skipped: true, summary: 'reason three' }),
      makeResult('browser/s4', { passed: true, skipped: true, summary: 'reason four' }),
    ];
    const summary: ScoreSummary = buildScoreSummary(skippedResults);
    const model = makeModel(skippedResults, { summary });

    const out = renderReport(model, richCaps, createPainter(richCaps));
    const plain = stripAnsi(out);

    expect(plain.match(/n\/a/g)).toHaveLength(4);
    expect(plain).toContain('0 of 4 checks ran  ·  4 skipped (auth, chaos, cage, +1 more)');
  });

  it('sanitizes hostile escape sequences in summary, target, fixHint, and savedFiles', () => {
    const hostile = makeResult('chaos/evil', {
      passed: false,
      severity: 'high',
      summary: `Bad ${ESC}[2J summary`,
      evidence: `Raw ${ESC}[31m evidence`,
      affectedTarget: `/api/${ESC}[2J`,
      fixHint: `Fix ${ESC}[2J now.`,
    });
    const model = makeModel([hostile], {
      savedFiles: [{ label: `log${ESC}[2J`, path: `./out${ESC}[2J.md` }],
    });

    const out = renderReport(model, richCaps, createPainter(richCaps));
    expect(out).not.toContain(`${ESC}[2J`);
    expect(out).toContain('\\u{1b}[2J');
  });

  it('fits narrow (60) and wide (100) widths without overflowing any line', () => {
    const results = [
      makeResult('chaos/long-summary', {
        passed: false,
        severity: 'high',
        summary:
          'A very long summary describing a malformed JSON payload causing an unhandled stack trace leak in production',
        affectedTarget: '/api/v1/checkout/organizations/extremely-long-nested-route-handler-path',
        fixHint:
          'Wrap JSON.parse in a try/catch block and return a clean 400 Bad Request response without leaking internal stack traces or environment details.',
      }),
    ];
    const model = makeModel(results, {
      savedFiles: [
        { label: 'dossier', path: '/very/long/path/to/output/crashbuddy-fixes-report.md' },
      ],
    });

    for (const width of [60, 100]) {
      const caps: TerminalCapabilities = { color: true, unicode: true, animate: false, width };
      const out = renderReport(model, caps, createPainter(caps));
      for (const line of out.split('\n')) {
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });

  it('emits zero ESC characters and zero non-ASCII characters when color and unicode are off', () => {
    const asciiCaps: TerminalCapabilities = {
      color: false,
      unicode: false,
      animate: false,
      width: 60,
    };
    const results = [
      makeResult('auth/fail', {
        passed: false,
        severity: 'high',
        summary: 'Admin route accepts unauthenticated requests',
        affectedTarget: '/api/admin/users',
        fixHint: 'Require a verified session token before returning user records.',
      }),
      makeResult('browser/skip', {
        passed: true,
        skipped: true,
        summary: '--no-browser',
      }),
    ];
    const model = makeModel(results, {
      cageTelemetry: {
        memoryLimitMb: 256,
        sampleCount: 4,
        peakHeapMb: 90.5,
        maxEventLoopP99Ms: 8.1,
        fsWriteViolationCount: 0,
        outboundCallCount: 1,
      },
      savedFiles: [{ label: 'dossier', path: './fixes.md' }],
    });

    const out = renderReport(model, asciiCaps, createPainter(asciiCaps));
    expect(out).not.toContain(ESC);
    expect(out).not.toMatch(/[^\x20-\x7e\n]/);

    for (const line of out.split('\n')) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(asciiCaps.width);
    }
  });
});

describe('renderReport technical style', () => {
  const caps: TerminalCapabilities = { color: false, unicode: true, animate: false, width: 80 };
  const painter = createPainter(caps);

  it('lists every finding with its check id, location, evidence and the full fix hint', () => {
    const findings = Array.from({ length: 7 }, (_, index) =>
      makeResult(`config/check-${String(index)}`, {
        passed: false,
        severity: 'medium',
        summary: `Problem number ${String(index)}`,
        affectedTarget: `src/file-${String(index)}.py`,
        evidence: 'src/a.py:1  first line\nsrc/a.py:2  second line',
        fixHint: 'Do the first thing. Then do the second thing as well.',
      }),
    );
    const plain = stripAnsi(
      renderReport(makeModel(findings, { style: 'technical' }), caps, painter),
    );

    expect(plain).toContain('Findings (7)');
    expect(plain).not.toContain('Fix first');
    expect(plain).not.toContain('more in the full report');
    for (let index = 0; index < 7; index += 1) {
      expect(plain).toContain(`config/check-${String(index)}`);
      expect(plain).toContain(`src/file-${String(index)}.py`);
    }
    expect(plain).toContain('evidence src/a.py:1 first line');
    expect(plain).toContain('src/a.py:2 second line');
    expect(plain).toContain('Then do the second thing as well.');
  });

  it('caps long evidence, and explains each skipped check under "Not tested"', () => {
    const noisy = makeResult('config/noisy', {
      passed: false,
      summary: 'Noisy',
      evidence: Array.from({ length: 9 }, (_, i) => `line ${String(i)}`).join('\n'),
    });
    const skipped = makeResult('browser/b', {
      passed: true,
      skipped: true,
      summary: 'Skipped: --no-browser',
    });
    const plain = stripAnsi(
      renderReport(makeModel([noisy, skipped], { style: 'technical' }), caps, painter),
    );

    expect(plain).toContain('+ 3 more line(s)');
    expect(plain).not.toContain('line 8');
    expect(plain).toContain('Not tested');
    expect(plain).toMatch(/browser\/b\s+--no-browser/);
  });

  it('never lets terminal control codes from a finding through, and keeps lines inside the width', () => {
    const hostile = makeResult('config/evil', {
      passed: false,
      summary: `Bad ${ESC}[31mred${ESC}]0;title\u0007 text`,
      evidence: `path ${ESC}[2J ${'x'.repeat(200)}`,
    });
    const out = renderReport(makeModel([hostile], { style: 'technical' }), caps, painter);
    expect(out).not.toContain(ESC);
    for (const line of out.split('\n')) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(caps.width);
    }
  });

  it('keeps the friendly style as the default', () => {
    const failing = makeResult('config/x', { passed: false, summary: 'Broken' });
    const plain = stripAnsi(renderReport(makeModel([failing]), caps, painter));
    expect(plain).toContain('Fix first');
    expect(plain).not.toContain('Findings (');
  });
});
