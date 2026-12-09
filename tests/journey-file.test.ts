import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  JOURNEY_FILE_NAME,
  loadJourneyFile,
  MAX_JOURNEYS,
  MAX_STEPS_PER_JOURNEY,
  parseJourneyFile,
} from '../src/explorer/journey-file.js';

const signUp = {
  name: 'Sign up',
  steps: [
    { action: 'goto', path: '/signup' },
    { action: 'fill', target: 'Email', value: '{{unique}}@example.test' },
    { action: 'fill', selector: '#pw', value: '{{userA.password}}' },
    { action: 'click', target: 'Create account' },
    { action: 'expect', text: 'Welcome' },
    { action: 'wait', ms: 200 },
  ],
};
const accounts = { userA: { email: 'a@example.test', password: 'env:TEST_USER_A_PASSWORD' } };

function messageOf(raw: unknown): string {
  try {
    parseJourneyFile(raw);
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

describe('parseJourneyFile', () => {
  it('reads a full file into typed steps', () => {
    const file = parseJourneyFile({ accounts, journeys: [signUp] });
    expect(file.accounts).toEqual(accounts);
    expect(file.journeys).toHaveLength(1);
    expect(file.journeys[0]?.steps).toEqual([
      { action: 'goto', path: '/signup' },
      { action: 'fill', target: { kind: 'text', text: 'Email' }, value: '{{unique}}@example.test' },
      {
        action: 'fill',
        target: { kind: 'selector', selector: '#pw' },
        value: '{{userA.password}}',
      },
      { action: 'click', target: { kind: 'text', text: 'Create account' } },
      { action: 'expect', expectation: { kind: 'text', text: 'Welcome' } },
      { action: 'wait', ms: 200 },
    ]);
  });

  it('works without accounts', () => {
    const file = parseJourneyFile({
      journeys: [{ name: 'Home', steps: [{ action: 'goto', path: '/' }] }],
    });
    expect(file.accounts).toEqual({});
  });

  it('supports the three kinds of expectation', () => {
    const file = parseJourneyFile({
      journeys: [
        {
          name: 'Checks',
          steps: [
            { action: 'expect', noText: 'Error' },
            { action: 'expect', urlContains: '/dashboard' },
          ],
        },
      ],
    });
    expect(file.journeys[0]?.steps).toEqual([
      { action: 'expect', expectation: { kind: 'noText', text: 'Error' } },
      { action: 'expect', expectation: { kind: 'urlContains', text: '/dashboard' } },
    ]);
  });

  it.each([
    ['not an object', 'text', 'one JSON object'],
    ['no journeys', {}, '"journeys" must be a list'],
    ['empty journeys', { journeys: [] }, 'at least one journey'],
    ['unknown top-level key', { journeys: [signUp], extra: 1 }, 'unknown setting "extra"'],
    ['journey without steps', { journeys: [{ name: 'X', steps: [] }] }, 'at least one step'],
    [
      'journey without name',
      { journeys: [{ steps: [{ action: 'goto', path: '/' }] }] },
      '"name" must be',
    ],
    [
      'duplicate names',
      { accounts, journeys: [signUp, signUp] },
      'two journeys are both named "Sign up"',
    ],
  ])('rejects %s', (_label, raw, expected) => {
    expect(messageOf(raw)).toContain(expected);
    expect(messageOf(raw)).toMatch(/^crashbuddy\.journeys\.json: /);
  });

  it.each([
    ['unknown action', { action: 'drag' }, 'must be one of goto, click, fill, expect, wait'],
    ['goto without slash', { action: 'goto', path: 'signup' }, 'must start with a single "/"'],
    [
      'goto to another site',
      { action: 'goto', path: '//evil.test' },
      'must start with a single "/"',
    ],
    [
      'click with both target kinds',
      { action: 'click', target: 'A', selector: '#a' },
      'exactly one of "target"',
    ],
    ['click with neither', { action: 'click' }, 'exactly one of "target"'],
    ['fill without value', { action: 'fill', target: 'Email' }, '"value" must be'],
    ['expect with two kinds', { action: 'expect', text: 'a', noText: 'b' }, 'exactly one of'],
    ['expect with none', { action: 'expect' }, 'exactly one of'],
    ['wait too long', { action: 'wait', ms: 60_000 }, 'between 1 and 5000'],
    ['wait not whole', { action: 'wait', ms: 1.5 }, 'between 1 and 5000'],
    [
      'unknown step property',
      { action: 'goto', path: '/', retries: 3 },
      'unknown property "retries"',
    ],
    ['step not an object', 'click', 'a step must be an object'],
    ['control character', { action: 'click', target: 'Save\u001b[31m' }, 'single line'],
    [
      'unknown placeholder',
      { action: 'fill', target: 'A', value: '{{nobody.email}}' },
      '{{nobody.email}} does not match',
    ],
  ])('rejects a step with %s and says where', (_label, step, expected) => {
    const message = messageOf({ journeys: [{ name: 'J', steps: [step] }] });
    expect(message).toContain(expected);
    expect(message).toContain('journey 1 ("J"): step 1: ');
  });

  it('accepts account placeholders only for declared fields', () => {
    const step = { action: 'fill', target: 'Email', value: '{{userA.email}}' };
    expect(() =>
      parseJourneyFile({ accounts, journeys: [{ name: 'J', steps: [step] }] }),
    ).not.toThrow();
    const missingField = { action: 'fill', target: 'Email', value: '{{userA.phone}}' };
    expect(messageOf({ accounts, journeys: [{ name: 'J', steps: [missingField] }] })).toContain(
      '{{userA.phone}} does not match',
    );
  });

  it.each([
    ['bad account name', { '1bad': { email: 'a' } }, 'the name must be'],
    ['reserved account name', { unique: { email: 'a' } }, 'not be "unique"'],
    ['empty account', { userA: {} }, 'at least one field'],
    ['bad field name', { userA: { 'e-mail': 'a' } }, 'field name "e-mail" is not allowed'],
    ['non-text field', { userA: { email: 5 } }, '"email" must be a non-empty text'],
    ['accounts not an object', ['x'], '"accounts" must be an object'],
  ])('rejects %s', (_label, badAccounts, expected) => {
    expect(messageOf({ accounts: badAccounts, journeys: [signUp] })).toContain(expected);
  });

  it('reads how many visitors a journey should be replayed with', () => {
    const step = { action: 'goto', path: '/' };
    const file = parseJourneyFile({ journeys: [{ name: 'Busy', visitors: 8, steps: [step] }] });
    expect(file.journeys[0]?.visitors).toBe(8);
    expect(
      parseJourneyFile({ journeys: [{ name: 'Calm', steps: [step] }] }).journeys[0],
    ).not.toHaveProperty('visitors');
    for (const bad of [1, 21, 2.5, '5']) {
      expect(messageOf({ journeys: [{ name: 'X', visitors: bad, steps: [step] }] })).toContain(
        '"visitors" must be a whole number between 2 and 20',
      );
    }
  });

  it('reads the login journey name and checks that it exists', () => {
    const journeys = [{ name: 'Log in', steps: [{ action: 'goto', path: '/login' }] }];
    expect(parseJourneyFile({ journeys, loginJourney: 'Log in' }).loginJourney).toBe('Log in');
    expect(parseJourneyFile({ journeys })).not.toHaveProperty('loginJourney');
    for (const bad of ['Sign in', 3]) {
      expect(messageOf({ journeys, loginJourney: bad })).toContain(
        '"loginJourney" must be the name of one of the journeys in the file',
      );
    }
  });

  it('enforces the size limits', () => {
    const many = Array.from({ length: MAX_JOURNEYS + 1 }, (_v, i) => ({
      name: `J${String(i)}`,
      steps: [{ action: 'goto', path: '/' }],
    }));
    expect(messageOf({ journeys: many })).toContain(`at most ${String(MAX_JOURNEYS)} journeys`);
    const longSteps = Array.from({ length: MAX_STEPS_PER_JOURNEY + 1 }, () => ({
      action: 'goto',
      path: '/',
    }));
    expect(messageOf({ journeys: [{ name: 'Long', steps: longSteps }] })).toContain(
      `at most ${String(MAX_STEPS_PER_JOURNEY)} steps`,
    );
    expect(
      messageOf({ journeys: [{ name: 'x'.repeat(81), steps: [{ action: 'goto', path: '/' }] }] }),
    ).toContain('longer than 80');
  });
});

describe('loadJourneyFile', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  async function projectWith(content?: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'crashbuddy-journeys-'));
    dirs.push(dir);
    if (content !== undefined) {
      await writeFile(join(dir, JOURNEY_FILE_NAME), content, 'utf8');
    }
    return dir;
  }

  it('returns undefined when there is no file', async () => {
    expect(await loadJourneyFile(await projectWith())).toBeUndefined();
  });

  it('loads a valid file', async () => {
    const file = await loadJourneyFile(
      await projectWith(JSON.stringify({ journeys: [signUp], accounts })),
    );
    expect(file?.journeys.map((journey) => journey.name)).toEqual(['Sign up']);
  });

  it('stops with a clear message for broken JSON and for an invalid file', async () => {
    await expect(loadJourneyFile(await projectWith('{ nope'))).rejects.toThrow(
      'crashbuddy.journeys.json: the file is not valid JSON.',
    );
    await expect(loadJourneyFile(await projectWith('{"journeys": []}'))).rejects.toThrow(
      'at least one journey',
    );
  });
});
