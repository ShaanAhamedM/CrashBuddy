import { describe, expect, it } from 'vitest';
import {
  describeAnswer,
  judgeAnswer,
  looksLikeErrorTrace,
  VERDICT_FIX_HINTS,
  VERDICT_SEVERITY,
  worstSeverity,
  type PageAnswer,
} from '../src/checks/underneath/fault-judge.js';
import { selectProbeRoutes } from '../src/checks/underneath/probe-routes.js';
import { DEFAULT_FAULT_TIMINGS, faultTimingsOf } from '../src/checks/underneath/timings.js';
import type { CheckContext } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';

function answered(status: number, durationMs = 50, leakedTrace = false): PageAnswer {
  return { kind: 'answered', status, durationMs, leakedTrace };
}

const PLAIN = { judgeWaiting: false, slowWaitThresholdMs: 7_000 };
const WAITING = { judgeWaiting: true, slowWaitThresholdMs: 7_000 };

describe('judgeAnswer', () => {
  it('accepts a calm error page: a 500 or 503 with no trace is not a failure', () => {
    for (const status of [200, 404, 429, 500, 502, 503, 504]) {
      expect(judgeAnswer(answered(status), PLAIN)).toBe('fine');
    }
  });

  it('flags a page that never answered as hung', () => {
    expect(judgeAnswer({ kind: 'no-answer', waitedMs: 12_000 }, PLAIN)).toBe('hung');
  });

  it('flags a closed connection as dropped', () => {
    expect(judgeAnswer({ kind: 'dropped' }, PLAIN)).toBe('dropped');
  });

  it('flags an error trace shown to the visitor, whatever the status', () => {
    expect(judgeAnswer(answered(500, 50, true), PLAIN)).toBe('leaked-trace');
    expect(judgeAnswer(answered(200, 50, true), PLAIN)).toBe('leaked-trace');
  });

  it('flags waiting for the whole slow delay, but only when judging waiting', () => {
    expect(judgeAnswer(answered(200, 8_050), WAITING)).toBe('waited-too-long');
    expect(judgeAnswer(answered(200, 7_000), WAITING)).toBe('waited-too-long');
    expect(judgeAnswer(answered(200, 6_900), WAITING)).toBe('fine');
    expect(judgeAnswer(answered(200, 8_050), PLAIN)).toBe('fine');
  });

  it('uses the threshold it is given', () => {
    const quick = { judgeWaiting: true, slowWaitThresholdMs: 500 };
    expect(judgeAnswer(answered(200, 600), quick)).toBe('waited-too-long');
    expect(judgeAnswer(answered(200, 400), quick)).toBe('fine');
  });
});

describe('looksLikeErrorTrace', () => {
  it('spots traces from Node, Python, Java, PHP, Ruby, .NET and Go', () => {
    const traces = [
      'Error: boom\n    at handler (/srv/app/routes/pay.js:12:5)\n    at next (/srv/app/node_modules/express/lib/router.js:1:1)',
      'Traceback (most recent call last):\n  File "app.py", line 3, in <module>',
      'java.lang.NullPointerException\n\tat com.shop.Cart.total(Cart.java:42)',
      'Fatal error: Uncaught Exception\nStack trace:\n#0 /var/www/index.php(3): pay()',
      "app/models/order.rb:17:in `charge'",
      'System.NullReferenceException: Object reference not set',
      'goroutine 17 [running]:\nmain.pay()',
    ];
    for (const trace of traces) {
      expect(looksLikeErrorTrace(trace)).toBe(true);
    }
  });

  it('does not mistake ordinary text for a trace', () => {
    for (const text of [
      'Payments are unavailable right now. Please try again.',
      '<h1>Learn about TypeError in JavaScript</h1>',
      'We were at the shop at 10:30',
      '',
    ]) {
      expect(looksLikeErrorTrace(text)).toBe(false);
    }
  });
});

describe('severity helpers', () => {
  it('ranks the verdicts', () => {
    expect(VERDICT_SEVERITY.hung).toBe('high');
    expect(VERDICT_SEVERITY.dropped).toBe('high');
    expect(VERDICT_SEVERITY['leaked-trace']).toBe('medium');
    expect(VERDICT_SEVERITY['waited-too-long']).toBe('medium');
    expect(VERDICT_SEVERITY.fine).toBe('info');
  });

  it('picks the worst severity, and info for nothing', () => {
    expect(worstSeverity([])).toBe('info');
    expect(worstSeverity(['low', 'medium'])).toBe('medium');
    expect(worstSeverity(['medium', 'high', 'low'])).toBe('high');
    expect(worstSeverity(['info', 'critical', 'high'])).toBe('critical');
  });

  it('has a fix hint for everything that can fail', () => {
    for (const kind of ['dropped', 'hung', 'leaked-trace', 'waited-too-long'] as const) {
      expect(VERDICT_FIX_HINTS[kind].length).toBeGreaterThan(20);
    }
  });
});

describe('describeAnswer', () => {
  it('says in plain words what the page did', () => {
    expect(describeAnswer(answered(200, 1_250))).toBe('answered 200 in 1.3 s');
    expect(describeAnswer(answered(500, 80, true))).toBe(
      'answered 500 in 0.1 s, showed an error trace',
    );
    expect(describeAnswer({ kind: 'no-answer', waitedMs: 12_000 })).toBe('no answer after 12 s');
    expect(describeAnswer({ kind: 'dropped' })).toBe('connection closed without an answer');
  });
});

function contextWith(overrides: Partial<CheckContext>): CheckContext {
  return {
    targetPath: '/tmp/probe-routes',
    discoveredRoutes: [],
    discovery: createEmptyDiscovery('/tmp/probe-routes'),
    ...overrides,
  };
}

describe('selectProbeRoutes', () => {
  it('puts the home page first and keeps plain pages', () => {
    const ctx = contextWith({ discoveredRoutes: ['/about', '/pricing', '/'] });
    expect(selectProbeRoutes(ctx)).toEqual(['/', '/about', '/pricing']);
  });

  it('never picks pages with a variable part, risky names, admin or webhook pages', () => {
    const ctx = contextWith({
      discoveredRoutes: [
        '/blog/[slug]',
        '/logout',
        '/account/delete',
        '/cart/checkout',
        '/api/payments',
        '/admin/users',
        '/api/webhooks/stripe',
        '/about',
      ],
    });
    expect(selectProbeRoutes(ctx)).toEqual(['/', '/about']);
  });

  it('leaves out pages the user asked to ignore, including the home page', () => {
    const ctx = contextWith({
      discoveredRoutes: ['/about', '/internal/tools'],
      ignoredRoutes: ['/', '/internal/*'],
    });
    expect(selectProbeRoutes(ctx)).toEqual(['/about']);
  });

  it('lists each page once and stops at the limit', () => {
    const many = Array.from({ length: 30 }, (_, index) => `/page-${String(index)}`);
    const ctx = contextWith({ discoveredRoutes: ['/about', '/about', ...many] });
    const chosen = selectProbeRoutes(ctx, 5);
    expect(chosen).toHaveLength(5);
    expect(new Set(chosen).size).toBe(5);
    expect(chosen.slice(0, 2)).toEqual(['/', '/about']);
  });
});

describe('fault timings', () => {
  it('uses the defaults unless the run overrides them', () => {
    expect(faultTimingsOf(contextWith({}))).toEqual(DEFAULT_FAULT_TIMINGS);
    expect(faultTimingsOf(contextWith({ faultTimings: { faultTimeoutMs: 900 } }))).toEqual({
      ...DEFAULT_FAULT_TIMINGS,
      faultTimeoutMs: 900,
    });
  });

  it('waits a little less than the slow service delay before calling a page too patient', () => {
    expect(DEFAULT_FAULT_TIMINGS.slowWaitThresholdMs).toBeLessThan(8_000);
    expect(DEFAULT_FAULT_TIMINGS.faultTimeoutMs).toBeGreaterThan(8_000);
  });
});
