import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { journeysCheck } from '../src/checks/explorer/journeys.js';
import { JOURNEY_FILE_NAME } from '../src/explorer/journey-file.js';
import type { CheckContext } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { startJourneySite } from './helpers/journey-site.js';
import { cleanupMockServers } from './helpers/mock-server.js';

const sessions: BrowserSession[] = [];
const projectDirs: string[] = [];
const passwordVariable = 'CRASHBUDDY_TEST_JOURNEY_PASSWORD';
const password = ['hunter', 'Zk39xQ'].join('-');

afterEach(async () => {
  Reflect.deleteProperty(process.env, passwordVariable);
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(projectDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  await cleanupMockServers();
});

async function projectWithJourneys(content?: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'crashbuddy-journey-check-'));
  projectDirs.push(dir);
  if (content !== undefined) {
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    await writeFile(join(dir, JOURNEY_FILE_NAME), text, 'utf8');
  }
  return dir;
}

function makeContext(targetPath: string, overrides: Partial<CheckContext> = {}): CheckContext {
  const session = createBrowserSession();
  sessions.push(session);
  return {
    targetPath,
    discoveredRoutes: ['/'],
    discovery: createEmptyDiscovery(targetPath),
    browserSession: session,
    ...overrides,
  };
}

const signUpJourney = {
  name: 'Sign up',
  steps: [
    { action: 'goto', path: '/signup' },
    { action: 'fill', target: 'Email', value: '{{unique}}@example.test' },
    { action: 'fill', target: 'Password', value: '{{userA.password}}' },
    { action: 'click', target: 'Create account' },
    { action: 'expect', text: 'Welcome aboard' },
  ],
};
const accounts = { userA: { password: `env:${passwordVariable}` } };

describe('explorer/journeys', () => {
  it('passes when every journey completes', async () => {
    process.env[passwordVariable] = password;
    const site = await startJourneySite();
    const dir = await projectWithJourneys({ accounts, journeys: [signUpJourney] });
    const result = await journeysCheck.run(makeContext(dir, { localUrl: site.handle.url }));
    expect(result).toMatchObject({ passed: true, severity: 'info' });
    expect(result.summary).toBe('All 1 journey(s) completed: Sign up.');
    expect(site.signups).toHaveLength(1);
    expect(site.signups[0]?.password).toBe(password);
  }, 120_000);

  it('fails with the journey name, the step and the reason, without leaking the password', async () => {
    process.env[passwordVariable] = password;
    const site = await startJourneySite();
    const broken = {
      name: 'Checkout',
      steps: [
        { action: 'goto', path: '/signup' },
        { action: 'fill', target: 'Password', value: '{{userA.password}}' },
        { action: 'click', target: 'Pay now' },
      ],
    };
    const dir = await projectWithJourneys({ accounts, journeys: [signUpJourney, broken] });
    const result = await journeysCheck.run(makeContext(dir, { localUrl: site.handle.url }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.summary).toBe('1 of 2 journey(s) failed.');
    expect(result.evidence).toBe(
      '"Checkout" failed at step 3 (click "Pay now"): it was not found, or not ready to use, in time.',
    );
    expect(result.fixHint).toBeTruthy();
    expect(JSON.stringify(result)).not.toContain(password);
  }, 120_000);

  it('reports a medium finding when a journey works but the app reports errors', async () => {
    const site = await startJourneySite();
    const flaky = {
      name: 'Open flaky page',
      steps: [
        { action: 'goto', path: '/flaky' },
        { action: 'expect', text: 'Flaky' },
      ],
    };
    const dir = await projectWithJourneys({ journeys: [flaky] });
    const result = await journeysCheck.run(makeContext(dir, { localUrl: site.handle.url }));
    expect(result.severity).toBe('medium');
    expect(result.evidence).toContain(
      '"Open flaky page" worked, but the app reported: 500 GET /api/boom',
    );
  }, 120_000);

  it.each([
    ['no journeys file', undefined, 'no crashbuddy.journeys.json in the project'],
    ['a broken file', '{ nope', 'crashbuddy.journeys.json: the file is not valid JSON.'],
    ['an invalid file', { journeys: [] }, 'at least one journey'],
    ['an unset password variable', { accounts, journeys: [signUpJourney] }, passwordVariable],
  ])('skips with the reason for %s', async (_label, content, expected) => {
    const site = await startJourneySite();
    const dir = await projectWithJourneys(content);
    const result = await journeysCheck.run(makeContext(dir, { localUrl: site.handle.url }));
    expect(result).toMatchObject({ passed: true, skipped: true });
    expect(result.summary).toContain(expected);
    expect(site.signups).toHaveLength(0);
  });

  it('skips without a server and with --no-browser', async () => {
    const dir = await projectWithJourneys({ journeys: [signUpJourney], accounts: {} });
    expect(await journeysCheck.run(makeContext(dir))).toMatchObject({ skipped: true });
    expect(
      await journeysCheck.run(
        makeContext(dir, { localUrl: 'http://127.0.0.1:9', skipBrowser: true }),
      ),
    ).toMatchObject({ skipped: true });
  });
});
