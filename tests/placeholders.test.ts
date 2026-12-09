import { describe, expect, it } from 'vitest';
import {
  createSecretScrubber,
  createUniqueToken,
  findPlaceholders,
  renderTemplate,
  resolveAccounts,
} from '../src/explorer/placeholders.js';

const secret = ['pw', 'Zk39xQ'].join('-');

describe('findPlaceholders', () => {
  it('lists names in order and ignores spacing', () => {
    expect(findPlaceholders('{{unique}}@x.test {{ userA.password }} {{userA.email}}')).toEqual([
      'unique',
      'userA.password',
      'userA.email',
    ]);
    expect(findPlaceholders('no placeholders {single} here')).toEqual([]);
  });
});

describe('resolveAccounts', () => {
  it('reads env: values from the environment and keeps plain values', () => {
    const resolved = resolveAccounts(
      { userA: { email: 'a@example.test', password: 'env:TEST_PW' } },
      { TEST_PW: secret },
    );
    expect(resolved).toEqual({ userA: { email: 'a@example.test', password: secret } });
  });

  it('names the missing variable but never a value', () => {
    expect(() =>
      resolveAccounts({ userA: { password: 'env:TEST_PW' } }, { OTHER: secret }),
    ).toThrow(/environment variable TEST_PW, but it is not set/);
    expect(() => resolveAccounts({ userA: { password: 'env:TEST_PW' } }, { TEST_PW: '' })).toThrow(
      /TEST_PW/,
    );
  });

  it('treats an invalid variable name as not set', () => {
    expect(() => resolveAccounts({ userA: { password: 'env:bad name' } }, {})).toThrow(/not set/);
  });
});

describe('renderTemplate', () => {
  const values = {
    accounts: { userA: { email: 'a@example.test', password: secret } },
    unique: 'abc123',
  };

  it('fills unique and account fields', () => {
    expect(renderTemplate('{{unique}}+x@example.test', values)).toBe('abc123+x@example.test');
    expect(renderTemplate('{{userA.email}}|{{ userA.password }}', values)).toBe(
      `a@example.test|${secret}`,
    );
  });

  it('throws for an unknown placeholder without revealing account data', () => {
    expect(() => renderTemplate('{{userB.email}}', values)).toThrow(
      'The placeholder {{userB.email}} does not match any account field.',
    );
    expect(() => renderTemplate('{{userA}}', values)).toThrow(/does not match/);
    expect(() => renderTemplate('{{userA.a.b}}', values)).toThrow(/does not match/);
  });

  it('does not let a value be re-expanded as another placeholder', () => {
    const tricky = { accounts: { userA: { email: '{{unique}}' } }, unique: 'abc123' };
    expect(renderTemplate('{{userA.email}}', tricky)).toBe('{{unique}}');
  });
});

describe('createUniqueToken', () => {
  it('is short, lower-case hex and different each time', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => createUniqueToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(token).toMatch(/^[0-9a-f]{8}$/);
    }
  });
});

describe('createSecretScrubber', () => {
  it('hides every account value, longest first', () => {
    const scrub = createSecretScrubber({
      userA: { password: secret, token: `${secret}-extended` },
    });
    expect(scrub(`typed ${secret} then ${secret}-extended`)).toBe('typed [hidden] then [hidden]');
  });

  it('leaves very short values alone and text without secrets unchanged', () => {
    const scrub = createSecretScrubber({ userA: { pin: '12', password: secret } });
    expect(scrub('pin 12 is fine')).toBe('pin 12 is fine');
    expect(scrub('nothing to hide')).toBe('nothing to hide');
  });
});
