import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../src/core/audit-runner.js';
import type { AuditProgressEvent } from '../src/core/progress-events.js';
import type { CheckPlugin, CheckResult } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function passing(id: string): CheckResult {
  return {
    id,
    passed: true,
    severity: 'info',
    summary: 'fine',
    evidence: '',
    durationMs: 1,
  };
}

function makePlugin(id: string, run: CheckPlugin['run']): CheckPlugin {
  return {
    id,
    name: `Name of ${id}`,
    category: 'config',
    requiresServer: false,
    run,
  };
}

function describeEvent(event: AuditProgressEvent): string {
  switch (event.type) {
    case 'stage':
      return `stage:${event.stage}:${event.status}`;
    case 'check-start':
      return `check-start:${event.id}:${String(event.index)}/${String(event.total)}`;
    case 'check-done':
      return `check-done:${event.result.id}:${event.result.passed ? 'pass' : 'fail'}:${String(event.index)}/${String(event.total)}`;
  }
}

describe('runAudit progress events', () => {
  it('reports every stage and every check in order, and keeps going when a check crashes', async () => {
    const dir = await createTempDir();
    const events: AuditProgressEvent[] = [];

    const audit = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      plugins: [
        makePlugin('config/first', async () => passing('config/first')),
        makePlugin('config/boom', async () => {
          throw new Error('kaboom');
        }),
        makePlugin('config/last', async () => passing('config/last')),
      ],
      onEvent: (event) => events.push(event),
    });

    expect(events.map(describeEvent)).toEqual([
      'stage:discovery:start',
      'stage:discovery:done',
      'stage:server:skipped',
      'stage:checks:start',
      'check-start:config/first:1/3',
      'check-done:config/first:pass:1/3',
      'check-start:config/boom:2/3',
      'check-done:config/boom:fail:2/3',
      'check-start:config/last:3/3',
      'check-done:config/last:pass:3/3',
      'stage:checks:done',
      'stage:cleanup:start',
      'stage:cleanup:done',
    ]);
    expect(audit.results.map((result) => result.id)).toEqual([
      'config/first',
      'config/boom',
      'config/last',
    ]);

    const discoveryDone = events.find(
      (event) => event.type === 'stage' && event.stage === 'discovery' && event.status === 'done',
    );
    expect(discoveryDone).toMatchObject({ detail: 'No known web stack found' });
    const serverSkipped = events.find(
      (event) => event.type === 'stage' && event.stage === 'server',
    );
    expect(serverSkipped).toMatchObject({
      status: 'skipped',
      detail: 'not a Next.js project',
    });
  });

  it('never puts a secret in a check-done event', async () => {
    const dir = await createTempDir();
    const events: AuditProgressEvent[] = [];

    await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      plugins: [
        makePlugin('config/leaky', async () => ({
          id: 'config/leaky',
          passed: false,
          severity: 'high',
          summary: 'Found sk_live_FAKE_CRASHBUDDY_KEY_12345 in a file',
          evidence: 'value: sk_live_FAKE_CRASHBUDDY_KEY_12345',
          durationMs: 1,
        })),
      ],
      onEvent: (event) => events.push(event),
    });

    expect(JSON.stringify(events)).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');
    expect(events.some((event) => event.type === 'check-done')).toBe(true);
  });

  it('survives a progress listener that throws: warns once, stops sending events, finishes the audit', async () => {
    const dir = await createTempDir();
    const warnings: string[] = [];
    let delivered = 0;

    const audit = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      plugins: [
        makePlugin('config/a', async () => passing('config/a')),
        makePlugin('config/b', async () => passing('config/b')),
      ],
      onEvent: () => {
        delivered += 1;
        throw new Error('screen exploded');
      },
      onWarn: (message) => warnings.push(message),
    });

    expect(audit.results).toHaveLength(2);
    expect(delivered).toBe(1);
    expect(warnings.filter((message) => message.includes('screen exploded'))).toHaveLength(1);
  });

  it('still closes the cleanup stage when the audit is cancelled', async () => {
    const dir = await createTempDir();
    const events: AuditProgressEvent[] = [];
    const controller = new AbortController();

    await expect(
      runAudit({
        targetDir: dir,
        server: false,
        browser: false,
        signal: controller.signal,
        plugins: [
          makePlugin('config/first', async () => {
            controller.abort(new Error('user cancelled'));
            return passing('config/first');
          }),
          makePlugin('config/second', async () => passing('config/second')),
        ],
        onEvent: (event) => events.push(event),
      }),
    ).rejects.toThrow();

    const described = events.map(describeEvent);
    expect(described).toContain('stage:checks:failed');
    expect(described).toContain('stage:cleanup:start');
    expect(described).toContain('stage:cleanup:done');
    expect(described).not.toContain('check-start:config/second:2/2');
  });

  it('adds no events and changes nothing when no listener is given', async () => {
    const dir = await createTempDir();
    const audit = await runAudit({
      targetDir: dir,
      server: false,
      browser: false,
      plugins: [makePlugin('config/only', async () => passing('config/only'))],
    });
    expect(audit.results).toHaveLength(1);
    expect(audit.launchGatePassed).toBe(true);
  });

  it('never echoes a --url value, which may carry a token, in any event', async () => {
    const dir = await createTempDir();
    const events: AuditProgressEvent[] = [];

    await runAudit({
      targetDir: dir,
      url: 'http://127.0.0.1:9/?access=hunter2-secret#frag-secret',
      browser: false,
      plugins: [makePlugin('config/only', async () => passing('config/only'))],
      onEvent: (event) => events.push(event),
    });

    expect(JSON.stringify(events)).not.toContain('hunter2-secret');
    expect(JSON.stringify(events)).not.toContain('frag-secret');
    expect(events).toContainEqual({
      type: 'stage',
      stage: 'server',
      status: 'skipped',
      detail: 'using --url',
    });
  });
});
