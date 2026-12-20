import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { runAudit } from '../src/core/audit-runner.js';
import { formatTargetedRerunCommand } from '../src/core/format-dossier.js';
import { applyRunMode } from '../src/core/run-modes.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

const ids = (plugins: readonly { id: string }[]): string[] => plugins.map((plugin) => plugin.id);

describe('applyRunMode', () => {
  it('standard changes nothing', () => {
    expect(applyRunMode(DEFAULT_CHECK_PLUGINS, 'standard')).toBe(DEFAULT_CHECK_PLUGINS);
  });

  it('quick leaves out browser, Cage, fault and heavy load checks but keeps the rest', () => {
    const quick = ids(applyRunMode(DEFAULT_CHECK_PLUGINS, 'quick'));
    expect(quick).toContain('config/hardcoded-secrets');
    expect(quick).toContain('auth/open-admin-routes');
    expect(quick).toContain('chaos/malformed-json-stack-leak');
    for (const left of [
      'concurrency/api-load-stability',
      'cage/memory-and-event-loop',
      'browser/page-health-and-hydration',
      'explorer/journeys',
      'underneath/dependency-down',
    ]) {
      expect(quick).not.toContain(left);
    }
    expect(quick.length).toBeLessThan(DEFAULT_CHECK_PLUGINS.length);
    expect(quick.length).toBeGreaterThan(150);
  });

  it('crazy keeps every check and swaps in heavier load checks', () => {
    const crazy = applyRunMode(DEFAULT_CHECK_PLUGINS, 'crazy');
    expect(ids(crazy)).toEqual(ids(DEFAULT_CHECK_PLUGINS));
    const normal = DEFAULT_CHECK_PLUGINS.find(
      (plugin) => plugin.id === 'concurrency/api-load-stability',
    );
    const heavy = crazy.find((plugin) => plugin.id === 'concurrency/api-load-stability');
    expect(heavy).toBeDefined();
    expect(heavy).not.toBe(normal);
    expect(crazy.find((plugin) => plugin.id === 'concurrency/double-spend-race')).not.toBe(
      DEFAULT_CHECK_PLUGINS.find((plugin) => plugin.id === 'concurrency/double-spend-race'),
    );
  });
});

describe('modes in an audit', () => {
  it('quick runs fewer checks than standard on the same project', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const common = { targetDir: dir, server: false, browser: false } as const;
    const quick = await runAudit({ ...common, mode: 'quick' });
    const standard = await runAudit({ ...common });
    expect(quick.results.length).toBeLessThan(standard.results.length);
  });

  it('asking for one check by id works in quick mode too', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>hi</h1>' });
    const audit = await runAudit({
      targetDir: dir,
      server: false,
      mode: 'quick',
      onlyChecks: ['concurrency/api-load-stability'],
    });
    expect(audit.results.map((result) => result.id)).toEqual(['concurrency/api-load-stability']);
  });
});

describe('re-check commands', () => {
  it('carry --mode crazy, because a gentler re-check could pass a problem that crazy found', () => {
    const base = { targetInput: '.', checkId: 'concurrency/api-load-stability' } as const;
    expect(formatTargetedRerunCommand({ ...base, mode: 'crazy' })).toContain('--mode crazy');
    expect(formatTargetedRerunCommand({ ...base, mode: 'quick' })).not.toContain('--mode');
    expect(formatTargetedRerunCommand(base)).not.toContain('--mode');
  });
});
