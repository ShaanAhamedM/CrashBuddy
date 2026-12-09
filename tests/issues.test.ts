import { describe, expect, it } from 'vitest';
import {
  buildIssues,
  formatFixPrompt,
  MAX_EVIDENCE_LINE_LENGTH,
  MAX_EVIDENCE_LINES,
  summarizeIssue,
} from '../src/core/issues.js';
import type { AuthConfig } from '../src/types/auth.js';
import type { CheckResult } from '../src/types/check.js';

function failed(overrides: Partial<CheckResult> & Pick<CheckResult, 'id'>): CheckResult {
  return {
    passed: false,
    severity: 'high',
    summary: 'Something is wrong.',
    evidence: 'proof line',
    durationMs: 3,
    ...overrides,
  };
}

const RERUN = { targetInput: '/work/shop' };

describe('buildIssues', () => {
  it('makes one issue per failed check and ignores passes and skips', () => {
    const issues = buildIssues(
      [
        failed({ id: 'config/cors-and-headers' }),
        {
          id: 'auth/open-admin-routes',
          passed: true,
          severity: 'info',
          summary: 'ok',
          evidence: '',
          durationMs: 1,
        },
        {
          id: 'explorer/journeys',
          passed: true,
          skipped: true,
          severity: 'info',
          summary: 'skipped',
          evidence: '',
          durationMs: 1,
        },
      ],
      '/work/shop',
      RERUN,
    );
    expect(issues.map((issue) => issue.id)).toEqual(['config/cors-and-headers']);
  });

  it('keeps the check id as the issue id so it is steady between audits', () => {
    const first = buildIssues([failed({ id: 'chaos/malformed-json-stack-leak' })], '/p', RERUN);
    const second = buildIssues([failed({ id: 'chaos/malformed-json-stack-leak' })], '/p', RERUN);
    expect(first[0]?.id).toBe('chaos/malformed-json-stack-leak');
    expect(second[0]?.id).toBe(first[0]?.id);
  });

  it('puts the worst first, and sorts by id inside a severity', () => {
    const issues = buildIssues(
      [
        failed({ id: 'z/low', severity: 'low' }),
        failed({ id: 'b/high', severity: 'high' }),
        failed({ id: 'a/critical', severity: 'critical' }),
        failed({ id: 'a/high', severity: 'high' }),
        failed({ id: 'm/medium', severity: 'medium' }),
      ],
      '/p',
      RERUN,
    );
    expect(issues.map((issue) => issue.id)).toEqual([
      'a/critical',
      'a/high',
      'b/high',
      'm/medium',
      'z/low',
    ]);
  });

  it('names the score area from the check id', () => {
    const [security, reliability, performance, quality] = buildIssues(
      [
        failed({ id: 'auth/idor-cross-account' }),
        failed({ id: 'underneath/recovery' }),
        failed({ id: 'cage/memory-and-event-loop' }),
        failed({ id: 'explorer/broken-links' }),
      ],
      '/p',
      RERUN,
    );
    expect([security?.area, reliability?.area, performance?.area, quality?.area].sort()).toEqual([
      'performance',
      'quality',
      'reliability',
      'security',
    ]);
    expect(buildIssues([failed({ id: 'auth/x' })], '/p', RERUN)[0]?.areaLabel).toBe('Security');
  });

  it('carries the place, the files and a default fix hint', () => {
    const [issue] = buildIssues(
      [
        failed({
          id: 'config/hardcoded-secrets',
          affectedTarget: 'src/pay.ts',
          locations: [{ file: 'src/pay.ts', line: 3 }],
        }),
      ],
      '/p',
      RERUN,
    );
    expect(issue?.target).toBe('src/pay.ts');
    expect(issue?.locations).toEqual([{ file: 'src/pay.ts', line: 3 }]);
    expect(issue?.fixHint).toContain('resolve the reported issue');
  });

  it('gives a project-wide issue no target and no files', () => {
    const [issue] = buildIssues([failed({ id: 'config/missing-gitignore' })], '/p', RERUN);
    expect(issue?.target).toBeUndefined();
    expect(issue?.locations).toEqual([]);
  });

  it('flattens a long, multi-line summary and hint to one line each', () => {
    const [issue] = buildIssues(
      [
        failed({
          id: 'a/b',
          summary: 'First line.\n  Second line.',
          fixHint: 'Do this.\nThen that.',
        }),
      ],
      '/p',
      RERUN,
    );
    expect(issue?.title).toBe('First line. Second line.');
    expect(issue?.fixHint).toBe('Do this. Then that.');
  });

  it('shortens evidence: limited lines, limited length, blanks dropped', () => {
    const many = Array.from({ length: 25 }, (_, index) => `proof ${String(index)}`).join('\n\n');
    const long = 'x'.repeat(MAX_EVIDENCE_LINE_LENGTH * 2);
    const issues = buildIssues(
      [failed({ id: 'a/many', evidence: many }), failed({ id: 'a/long', evidence: long })],
      '/p',
      RERUN,
    );
    const many25 = issues.find((issue) => issue.id === 'a/many');
    const longLine = issues.find((issue) => issue.id === 'a/long');
    expect(many25?.evidence).toHaveLength(MAX_EVIDENCE_LINES + 1);
    expect(many25?.evidence.at(-1)).toBe('(15 more lines)');
    expect(longLine?.evidence[0]?.length).toBe(MAX_EVIDENCE_LINE_LENGTH);
    expect(longLine?.evidence[0]?.endsWith('…')).toBe(true);
  });

  it('removes terminal control characters from everything it shows', () => {
    const [issue] = buildIssues(
      [
        failed({
          id: 'a/b',
          summary: 'Bad \u001b[31mred\u001b[0m text',
          evidence: 'line \u0007 bell',
        }),
      ],
      '/p',
      RERUN,
    );
    expect(JSON.stringify(issue)).not.toContain('\u001b');
    expect(JSON.stringify(issue)).not.toContain('\u0007');
  });

  it('never carries a secret, even when given unscrubbed results', () => {
    const auth: AuthConfig = {
      userA: { headers: { Authorization: 'Bearer super_secret_token_A_999' } },
    };
    const key = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
    const [issue] = buildIssues(
      [
        failed({
          id: 'a/b',
          summary: `Leaked ${key}`,
          evidence: 'header: super_secret_token_A_999',
          affectedTarget: `/api?token=${key}`,
          fixHint: `Rotate ${key}`,
        }),
      ],
      `/work/${key}`,
      { ...RERUN, auth },
    );
    const everything = JSON.stringify(issue);
    expect(everything).not.toContain(key);
    expect(everything).not.toContain('super_secret_token_A_999');
  });

  it('gives a command that re-runs only this check', () => {
    const [issue] = buildIssues([failed({ id: 'config/cors-and-headers' })], '/p', {
      targetInput: '/work/my shop',
      url: 'http://127.0.0.1:3000',
      platform: 'linux',
    });
    expect(issue?.verifyCommand).toContain("crashbuddy run '/work/my shop'");
    expect(issue?.verifyCommand).toContain('--only config/cors-and-headers');
    expect(issue?.verifyCommand).toContain('--url http://127.0.0.1:3000');
  });

  it('only asks for a rebuild on Next.js projects', () => {
    const rerun = { targetInput: '/work/shop', platform: 'linux' as const };
    const check = failed({ id: 'chaos/malformed-json-stack-leak' });
    const [next] = buildIssues([check], '/p', rerun, { isNextJs: true });
    const [other] = buildIssues([check], '/p', rerun, { isNextJs: false });
    expect(next?.verifyCommand).toContain('--force-build');
    expect(other?.verifyCommand).not.toContain('--force-build');
  });
});

describe('fix prompt', () => {
  const [issue] = buildIssues(
    [
      failed({
        id: 'config/hardcoded-secrets',
        severity: 'high',
        summary: 'Found a hard-coded key.',
        evidence: 'src/pay.ts:3  key found\nsrc/old.ts:9  key found',
        affectedTarget: 'src/pay.ts, src/old.ts',
        locations: [
          { file: 'src/pay.ts', line: 3 },
          { file: 'src/old.ts', line: 9 },
        ],
        fixHint: 'Move it to an environment variable.',
      }),
    ],
    '/work/shop',
    { targetInput: '/work/shop', platform: 'linux' },
  );

  it('is complete on its own: the problem, where, proof, direction and how to check', () => {
    const prompt = issue?.fixPrompt ?? '';
    expect(prompt).toContain('Fix one problem that CrashBuddy found in the project at /work/shop.');
    expect(prompt).toContain('Problem: Found a hard-coded key.');
    expect(prompt).toContain('Check: config/hardcoded-secrets (high, Security)');
    expect(prompt).toContain('Where: src/pay.ts, src/old.ts');
    expect(prompt).toContain('Files: src/pay.ts:3, src/old.ts:9');
    expect(prompt).toContain('Evidence:\n  src/pay.ts:3  key found\n  src/old.ts:9  key found');
    expect(prompt).toContain('Suggested direction: Move it to an environment variable.');
    expect(prompt).toContain('crashbuddy run /work/shop --only config/hardcoded-secrets');
  });

  it('keeps the assistant inside sensible limits', () => {
    const prompt = issue?.fixPrompt ?? '';
    expect(prompt).toContain('Do not turn the check off, delete tests');
    expect(prompt).toContain('secrets');
  });

  it('leaves out the lines it has nothing for', () => {
    const text = formatFixPrompt(
      {
        id: 'config/missing-gitignore',
        severity: 'medium',
        area: 'security',
        areaLabel: 'Security',
        title: 'No .gitignore.',
        locations: [],
        evidence: [],
        fixHint: 'Add one.',
        verifyCommand: 'crashbuddy run . --only config/missing-gitignore',
      },
      '/work/shop',
    );
    expect(text).not.toContain('Where:');
    expect(text).not.toContain('Files:');
    expect(text).not.toContain('Evidence:');
  });
});

describe('summarizeIssue', () => {
  it('keeps the short form: no proof and no prompt', () => {
    const [issue] = buildIssues(
      [failed({ id: 'a/b', affectedTarget: '/x', locations: [{ file: 'f.ts', line: 1 }] })],
      '/p',
      RERUN,
    );
    const summary = summarizeIssue(issue as NonNullable<typeof issue>);
    expect(Object.keys(summary).sort()).toEqual([
      'area',
      'id',
      'locations',
      'severity',
      'target',
      'title',
    ]);
    expect(JSON.stringify(summary)).not.toContain('Fix one problem');
  });
});
