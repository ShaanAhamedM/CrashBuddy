import { describe, expect, it } from 'vitest';
import {
  buildJsonAuditReportPayload,
  JSON_REPORT_SCHEMA_VERSION,
} from '../src/core/format-dossier.js';
import { buildScoreSummary, getScoreAreaForCheckId } from '../src/core/score-summary.js';
import { computeLaunchSurvivalVerdict } from '../src/core/survival-score.js';
import type { CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';

function makeResult(id: string, overrides: Partial<CheckResult> = {}): CheckResult {
  return {
    id,
    passed: true,
    severity: 'info',
    summary: 'ok',
    evidence: '',
    durationMs: 1,
    ...overrides,
  };
}

function failed(id: string, severity: CheckResult['severity']): CheckResult {
  return makeResult(id, { passed: false, severity, summary: `${id} failed` });
}

function skipped(id: string, reason: string): CheckResult {
  return makeResult(id, { skipped: true, summary: reason });
}

describe('getScoreAreaForCheckId', () => {
  it('maps every built-in category to its area', () => {
    expect(getScoreAreaForCheckId('auth/open-admin-routes')).toBe('security');
    expect(getScoreAreaForCheckId('config/leaked-client-secrets')).toBe('security');
    expect(getScoreAreaForCheckId('chaos/malformed-json-stack-leak')).toBe('reliability');
    expect(getScoreAreaForCheckId('concurrency/double-spend-race')).toBe('reliability');
    expect(getScoreAreaForCheckId('cage/memory-and-event-loop')).toBe('performance');
    expect(getScoreAreaForCheckId('browser/page-health-and-hydration')).toBe('quality');
  });

  it('puts unknown categories and ids without a slash into reliability', () => {
    expect(getScoreAreaForCheckId('custom/my-check')).toBe('reliability');
    expect(getScoreAreaForCheckId('no-slash')).toBe('reliability');
    expect(getScoreAreaForCheckId('')).toBe('reliability');
  });
});

describe('buildScoreSummary', () => {
  it('scores each area from its own checks and skips are never counted', () => {
    const summary = buildScoreSummary([
      failed('auth/open-admin-routes', 'high'),
      makeResult('config/workspace-sanity'),
      failed('chaos/malformed-json-stack-leak', 'medium'),
      skipped('cage/memory-and-event-loop', 'Cage is disabled (--no-cage).'),
      makeResult('browser/page-health-and-hydration'),
    ]);

    const byId = new Map(summary.areas.map((area) => [area.id, area]));
    expect(byId.get('security')).toMatchObject({ score: 85, ran: 2, failed: 1, skipped: 0 });
    expect(byId.get('reliability')).toMatchObject({ score: 94, ran: 1, failed: 1 });
    expect(byId.get('performance')).toMatchObject({ score: null, ran: 0, skipped: 1 });
    expect(byId.get('quality')).toMatchObject({ score: 100, ran: 1, failed: 0 });

    expect(summary.overall).toBe(79);
    expect(summary.verdict).toBe('RISKY');
  });

  it('keeps the overall score identical to the Launch Survival Score', () => {
    const results = [
      failed('auth/a', 'critical'),
      failed('chaos/b', 'high'),
      failed('cage/c', 'low'),
      skipped('browser/d', 'skipped'),
    ];
    const verdict = computeLaunchSurvivalVerdict(results);
    const summary = buildScoreSummary(results);
    expect(summary.overall).toBe(verdict.survivalScore);
    expect(summary.verdict).toBe(verdict.verdict);
  });

  it('reports coverage with the reason each check was skipped', () => {
    const summary = buildScoreSummary([
      makeResult('config/a'),
      skipped('browser/b', 'Browser checks skipped (--no-browser).'),
      skipped('cage/c', 'Cage is disabled.'),
    ]);

    expect(summary.coverage).toEqual({
      total: 3,
      ran: 1,
      skipped: 2,
      skippedChecks: [
        { id: 'browser/b', reason: 'Browser checks skipped (--no-browser).' },
        { id: 'cage/c', reason: 'Cage is disabled.' },
      ],
    });
  });

  it('lists findings worst first, then by id, and never lists skipped checks', () => {
    const summary = buildScoreSummary([
      failed('chaos/z', 'medium'),
      failed('auth/b', 'high'),
      skipped('browser/s', 'skipped'),
      failed('auth/a', 'high'),
      failed('config/x', 'critical'),
    ]);
    expect(summary.findings.map((finding) => finding.id)).toEqual([
      'config/x',
      'auth/a',
      'auth/b',
      'chaos/z',
    ]);
  });

  it('floors scores at 0 and returns a clean summary for no results', () => {
    const wrecked = buildScoreSummary([
      failed('auth/a', 'critical'),
      failed('auth/b', 'critical'),
      failed('auth/c', 'critical'),
    ]);
    expect(wrecked.overall).toBe(0);
    expect(wrecked.verdict).toBe('DO NOT SHIP');
    expect(wrecked.areas.find((area) => area.id === 'security')?.score).toBe(0);

    const empty = buildScoreSummary([]);
    expect(empty.overall).toBe(100);
    expect(empty.verdict).toBe('SHIP READY');
    expect(empty.areas.every((area) => area.score === null)).toBe(true);
    expect(empty.coverage).toEqual({ total: 0, ran: 0, skipped: 0, skippedChecks: [] });
    expect(empty.findings).toEqual([]);
  });

  it('always returns the four areas in display order', () => {
    expect(buildScoreSummary([]).areas.map((area) => area.id)).toEqual([
      'security',
      'reliability',
      'performance',
      'quality',
    ]);
  });
});

describe('JSON report v1', () => {
  it('carries a schema version, area scores and coverage next to the existing fields', () => {
    const results = [
      failed('auth/open-admin-routes', 'high'),
      skipped('browser/page-health-and-hydration', 'Browser checks skipped (--no-browser).'),
    ];
    const payload = buildJsonAuditReportPayload({
      targetPath: '/tmp/project',
      discovery: createEmptyDiscovery('/tmp/project'),
      results,
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 5,
    });

    expect(payload.schemaVersion).toBe(1);
    expect(payload.schemaVersion).toBe(JSON_REPORT_SCHEMA_VERSION);
    expect(payload.survivalScore).toBe(85);
    expect(payload.areaScores.map((area) => [area.id, area.score])).toEqual([
      ['security', 85],
      ['reliability', null],
      ['performance', null],
      ['quality', null],
    ]);
    expect(payload.coverage).toMatchObject({ total: 2, ran: 1, skipped: 1 });

    // The existing consumers keep working: the old fields are all still there.
    expect(payload.verdict).toBe('RISKY');
    expect(payload.launchGate).toBe('FAIL');
    expect(payload.scorecard.failed).toBe(1);
    expect(payload.results).toHaveLength(2);
  });
});
