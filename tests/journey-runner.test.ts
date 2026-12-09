import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { describeStep, runJourney, type JourneyOutcome } from '../src/explorer/journey-runner.js';
import { createSecretScrubber, type ResolvedAccounts } from '../src/explorer/placeholders.js';
import type { Journey, JourneyStep } from '../src/types/journey.js';
import { cleanupMockServers } from './helpers/mock-server.js';
import { startJourneySite, type JourneySite } from './helpers/journey-site.js';

const sessions: BrowserSession[] = [];
const password = ['hunter', 'Zk39xQ'].join('-');
const accounts: ResolvedAccounts = { userA: { email: 'a@example.test', password } };

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await cleanupMockServers();
});

const text = (value: string): { kind: 'text'; text: string } => ({ kind: 'text', text: value });

const signUpSteps: readonly JourneyStep[] = [
  { action: 'goto', path: '/signup' },
  { action: 'fill', target: text('Email'), value: '{{unique}}@example.test' },
  { action: 'fill', target: text('Password'), value: '{{userA.password}}' },
  { action: 'click', target: text('Create account') },
  { action: 'expect', expectation: { kind: 'text', text: 'Welcome aboard' } },
  { action: 'expect', expectation: { kind: 'urlContains', text: '/welcome' } },
];

async function play(
  site: JourneySite,
  steps: readonly JourneyStep[],
  extra: Partial<Parameters<typeof runJourney>[0]> = {},
): Promise<JourneyOutcome> {
  const session = createBrowserSession();
  sessions.push(session);
  const journey: Journey = { name: 'Test journey', steps };
  return session.withPage((page) =>
    runJourney({
      journey,
      baseUrl: site.handle.url,
      page,
      values: { accounts, unique: 'abc12345' },
      scrub: createSecretScrubber(accounts),
      stepTimeoutMs: 4_000,
      ...extra,
    }),
  );
}

describe('describeStep', () => {
  it('describes steps without showing any value', () => {
    expect(describeStep({ action: 'goto', path: '/signup' })).toBe('goto /signup');
    expect(describeStep({ action: 'click', target: text('Save') })).toBe('click "Save"');
    expect(
      describeStep({
        action: 'fill',
        target: { kind: 'selector', selector: '#pw' },
        value: 'secret',
      }),
    ).toBe('fill selector #pw');
    expect(describeStep({ action: 'expect', expectation: { kind: 'noText', text: 'Error' } })).toBe(
      'expect noText "Error"',
    );
    expect(describeStep({ action: 'wait', ms: 200 })).toBe('wait 200 ms');
  });
});

describe('runJourney', () => {
  it('plays a sign-up journey with the placeholders filled in', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, signUpSteps);
    expect(outcome.ok).toBe(true);
    expect(site.signups).toEqual([{ email: 'abc12345@example.test', password }]);
    expect(outcome.problems).toEqual([]);
  }, 120_000);

  it('names the first failing step and why, and stops there', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      ...signUpSteps.slice(0, 4),
      { action: 'expect', expectation: { kind: 'text', text: 'Thank you page' } },
      { action: 'click', target: text('Never reached') },
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      failedStep: 5,
      stepLabel: 'expect text "Thank you page"',
      reason: 'the expected text did not appear in time.',
    });
  }, 120_000);

  it('clicks the button, not a heading that has the same words', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      { action: 'goto', path: '/login' },
      { action: 'fill', target: text('Email'), value: 'tester@example.test' },
      { action: 'click', target: text('Log in') },
      { action: 'expect', expectation: { kind: 'urlContains', text: '/account' } },
      { action: 'expect', expectation: { kind: 'text', text: 'Your account' } },
    ]);
    expect(outcome.ok).toBe(true);
  }, 120_000);

  it('fails a click on something that is not on the page', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      { action: 'goto', path: '/signup' },
      { action: 'click', target: text('Buy now') },
    ]);
    expect(outcome).toMatchObject({
      ok: false,
      failedStep: 2,
      stepLabel: 'click "Buy now"',
      reason: 'it was not found on the page.',
    });
  }, 120_000);

  it('detects the app refusing the journey (a reused email)', async () => {
    const site = await startJourneySite();
    const reuse: readonly JourneyStep[] = signUpSteps.map((step) =>
      step.action === 'fill' && step.target.kind === 'text' && step.target.text === 'Email'
        ? { ...step, value: 'same@example.test' }
        : step,
    );
    expect((await play(site, reuse)).ok).toBe(true);
    const second = await play(site, reuse);
    expect(second).toMatchObject({ ok: false, failedStep: 5 });
  }, 120_000);

  it('fails when a page answers with an error status or is excluded', async () => {
    const site = await startJourneySite();
    expect(await play(site, [{ action: 'goto', path: '/nowhere' }])).toMatchObject({
      ok: false,
      failedStep: 1,
      reason: 'the page answered with HTTP 404.',
    });
    expect(
      await play(site, [{ action: 'goto', path: '/signup' }], { ignoredRoutes: ['/signup'] }),
    ).toMatchObject({ ok: false, reason: 'this address is excluded by --ignore-routes.' });
  }, 120_000);

  it('supports expecting text to be gone and a short wait', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      { action: 'goto', path: '/signup' },
      { action: 'wait', ms: 50 },
      { action: 'expect', expectation: { kind: 'noText', text: 'Email already taken' } },
    ]);
    expect(outcome.ok).toBe(true);
    const still = await play(site, [
      { action: 'goto', path: '/signup' },
      { action: 'expect', expectation: { kind: 'noText', text: 'Sign up' } },
    ]);
    expect(still).toMatchObject({ ok: false, reason: 'the text was still showing.' });
  }, 120_000);

  it('reports errors the app showed even when the journey succeeded', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      { action: 'goto', path: '/flaky' },
      { action: 'expect', expectation: { kind: 'text', text: 'Flaky' } },
    ]);
    expect(outcome.ok).toBe(true);
    expect(outcome.problems).toContainEqual({ kind: 'server-error', detail: '500 GET /api/boom' });
  }, 120_000);

  it('never puts a secret value into the outcome, even when Playwright quotes it', async () => {
    const site = await startJourneySite();
    const outcome = await play(site, [
      { action: 'goto', path: '/signup' },
      { action: 'click', target: { kind: 'selector', selector: `div[${password}` } },
    ]);
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain(password);
  }, 120_000);

  it('throws when the run is cancelled instead of reporting a failed journey', async () => {
    const site = await startJourneySite();
    const controller = new AbortController();
    controller.abort();
    await expect(
      play(site, [{ action: 'goto', path: '/signup' }], { signal: controller.signal }),
    ).rejects.toThrow();
  }, 120_000);
});
