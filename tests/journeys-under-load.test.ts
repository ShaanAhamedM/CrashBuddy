import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { journeysUnderLoadCheck } from '../src/checks/explorer/journeys-under-load.js';
import { JOURNEY_FILE_NAME } from '../src/explorer/journey-file.js';
import {
  isSlowedDown,
  replayUnderLoad,
  SLOWDOWN_FACTOR,
  SLOWDOWN_MIN_EXTRA_MS,
} from '../src/explorer/load-replay.js';
import type { CheckContext } from '../src/types/check.js';
import type { Journey } from '../src/types/journey.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { startJourneySite, type JourneySiteOptions } from './helpers/journey-site.js';
import { cleanupMockServers } from './helpers/mock-server.js';

const sessions: BrowserSession[] = [];
const projectDirs: string[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(projectDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await cleanupMockServers();
});

const signUpSteps = [
  { action: 'goto', path: '/signup' },
  { action: 'fill', target: 'Email', value: '{{unique}}@example.test' },
  { action: 'fill', target: 'Password', value: 'not-a-real-password-1' },
  { action: 'click', target: 'Create account' },
  { action: 'expect', text: 'Welcome aboard' },
];

async function checkWith(journeys: readonly object[], site: JourneySiteOptions = {}) {
  const running = await startJourneySite(site);
  const dir = await mkdtemp(join(tmpdir(), 'crashbuddy-load-check-'));
  projectDirs.push(dir);
  await writeFile(join(dir, JOURNEY_FILE_NAME), JSON.stringify({ journeys }), 'utf8');
  const session = createBrowserSession();
  sessions.push(session);
  const ctx: CheckContext = {
    targetPath: dir,
    discoveredRoutes: ['/'],
    discovery: createEmptyDiscovery(dir),
    browserSession: session,
    localUrl: running.handle.url,
  };
  return { result: await journeysUnderLoadCheck.run(ctx), running };
}

describe('isSlowedDown', () => {
  it('needs both a large factor and a large absolute delay', () => {
    expect(isSlowedDown(1_000, 1_000 * SLOWDOWN_FACTOR - 1)).toBe(false);
    expect(isSlowedDown(1_000, 1_000 + SLOWDOWN_MIN_EXTRA_MS - 1)).toBe(false);
    expect(isSlowedDown(1_000, Math.max(5_000, 1_000 + SLOWDOWN_MIN_EXTRA_MS))).toBe(true);
    // A very fast journey is not slow just because it took five times longer than almost nothing.
    expect(isSlowedDown(50, 400)).toBe(false);
    // A slow journey needs the factor, not only the extra seconds.
    expect(isSlowedDown(10_000, 20_000)).toBe(false);
    expect(isSlowedDown(10_000, 50_000)).toBe(true);
  });
});

describe('replayUnderLoad', () => {
  it('reports how many visitors failed and where, when the app breaks under shared use', async () => {
    const site = await startJourneySite({ failAfterSignups: 2 });
    const session = createBrowserSession();
    sessions.push(session);
    const journey: Journey = {
      name: 'Sign up',
      steps: [
        { action: 'goto', path: '/signup' },
        {
          action: 'fill',
          target: { kind: 'text', text: 'Email' },
          value: '{{unique}}@example.test',
        },
        { action: 'click', target: { kind: 'text', text: 'Create account' } },
        { action: 'expect', expectation: { kind: 'text', text: 'Welcome aboard' } },
      ],
    };
    const report = await replayUnderLoad({
      journey,
      baseUrl: site.handle.url,
      visitors: 4,
      accounts: {},
      scrub: (text) => text,
      stepTimeoutMs: 6_000,
      openPage: (use) => session.withPage(use),
    });
    expect(report.kind).toBe('measured');
    if (report.kind !== 'measured') {
      return;
    }
    // One alone + one more succeed, the other three get a 500.
    expect(report.failures).toHaveLength(3);
    expect(report.durationsMs).toHaveLength(1);
    expect(report.failures[0]).toMatchObject({ failedStep: 4 });
    expect(report.problems).toContainEqual({ kind: 'server-error', detail: '500 POST /signup' });
  }, 180_000);
});

describe('explorer/journeys-under-load', () => {
  it('passes when a journey holds up with several visitors, each with unique values', async () => {
    const { result, running } = await checkWith([
      { name: 'Sign up', visitors: 3, steps: signUpSteps },
    ]);
    expect(result).toMatchObject({ passed: true, severity: 'info' });
    expect(result.summary).toBe('1 journey(s) held up with several visitors at once.');
    expect(result.evidence).toContain('"Sign up": 3 visitors at once, slowest');
    expect(running.signups).toHaveLength(4);
  }, 180_000);

  it('fails with the visitor count, the failing step and a fix hint', async () => {
    const { result } = await checkWith([{ name: 'Sign up', visitors: 4, steps: signUpSteps }], {
      failAfterSignups: 2,
    });
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('"Sign up" with 4 visitors at once: 3 failed.');
    expect(result.evidence).toContain('at step 5 (expect text "Welcome aboard")');
    expect(result.evidence).toContain('The app reported: 500 POST /signup.');
    expect(result.fixHint).toBeTruthy();
  }, 180_000);

  it('does not load-test a journey that already fails alone, and says why', async () => {
    const broken = { name: 'Broken', steps: [{ action: 'goto', path: '/nowhere' }] };
    const { result: onlyBroken } = await checkWith([broken]);
    expect(onlyBroken).toMatchObject({ passed: true, skipped: true });
    expect(onlyBroken.summary).toContain('already fails for a single visitor');

    const { result: mixed } = await checkWith([
      broken,
      { name: 'Sign up', visitors: 2, steps: signUpSteps },
    ]);
    expect(mixed.passed).toBe(true);
    expect(mixed.evidence).toContain('"Broken" was not load-tested');
    expect(mixed.evidence).toContain('{{unique}}');
  }, 180_000);

  it('skips when there is no journeys file', async () => {
    const running = await startJourneySite();
    const dir = await mkdtemp(join(tmpdir(), 'crashbuddy-load-check-'));
    projectDirs.push(dir);
    const result = await journeysUnderLoadCheck.run({
      targetPath: dir,
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery(dir),
      localUrl: running.handle.url,
    });
    expect(result).toMatchObject({ passed: true, skipped: true });
  });
});
