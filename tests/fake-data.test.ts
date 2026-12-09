import { describe, expect, it } from 'vitest';
import { fakeValueFor, type FakeValue, type FormFieldInfo } from '../src/explorer/fake-data.js';

function makeField(overrides: Partial<FormFieldInfo> = {}): FormFieldInfo {
  return {
    tag: 'input',
    type: 'text',
    name: '',
    label: '',
    placeholder: '',
    required: false,
    ...overrides,
  };
}

describe('fakeValueFor — input types and tags', () => {
  it.each([
    ['hidden', 'not a field a person fills'],
    ['submit', 'not a field a person fills'],
    ['button', 'not a field a person fills'],
    ['image', 'not a field a person fills'],
    ['reset', 'not a field a person fills'],
    ['file', 'file uploads are not tried'],
    ['password', 'passwords are only filled from a test account'],
  ] as const)('skips %s inputs with "%s"', (type, reason) => {
    expect(fakeValueFor(makeField({ type }), 1)).toEqual({ kind: 'skip', reason });
  });

  it.each(['checkbox', 'radio'] as const)('checks %s inputs', (type) => {
    expect(fakeValueFor(makeField({ type }), 1)).toEqual({ kind: 'check' });
  });

  it.each([
    ['email', 3, 'crashbuddy+3@example.test'],
    ['tel', 7, '+1 555 010 0007'],
    ['url', 12, 'https://example.test/crashbuddy-12'],
    ['date', 1, '2030-01-15'],
    ['time', 1, '10:30'],
    ['datetime-local', 1, '2030-01-15T10:30'],
    ['month', 1, '2030-01'],
    ['week', 1, '2030-W03'],
    ['color', 1, '#3366cc'],
    ['search', 1, 'crashbuddy'],
  ] as const)('produces expected text for type=%s', (type, sequence, expected) => {
    expect(fakeValueFor(makeField({ type }), sequence)).toEqual({
      kind: 'text',
      value: expected,
    });
  });

  it('produces a test message for textarea', () => {
    expect(fakeValueFor(makeField({ tag: 'textarea', type: '' }), 4)).toEqual({
      kind: 'text',
      value: 'This is a CrashBuddy test message 4.',
    });
  });
});

describe('fakeValueFor — select', () => {
  it('picks the first non-empty option', () => {
    expect(
      fakeValueFor(makeField({ tag: 'select', type: '', options: ['', 'us', 'ca'] }), 1),
    ).toEqual({ kind: 'option', value: 'us' });
  });

  it('skips when only placeholder options or no options exist', () => {
    expect(fakeValueFor(makeField({ tag: 'select', type: '', options: ['', ''] }), 1)).toEqual({
      kind: 'skip',
      reason: 'no choice to pick',
    });
    expect(fakeValueFor(makeField({ tag: 'select', type: '' }), 1)).toEqual({
      kind: 'skip',
      reason: 'no choice to pick',
    });
  });
});

describe('fakeValueFor — number and range bounds', () => {
  it.each([
    ['number', undefined, undefined, '42'],
    ['range', '0', '100', '50'],
    ['number', '1', '2', '2'],
    ['number', '5', '5', '5'],
    ['number', '1.2', '3.8', '3'],
    ['number', '10', undefined, '11'],
    ['number', undefined, '10', '9'],
    ['number', '-10', undefined, '-9'],
    ['number', undefined, '0', '-1'],
    ['number', '10', '5', '10'],
    ['number', 'abc', undefined, '42'],
    ['number', 'abc', '10', '9'],
    ['number', '10', 'xyz', '11'],
    ['number', '', '', '42'],
  ] as const)('%s with min=%s max=%s -> %s', (type, min, max, expected) => {
    expect(fakeValueFor(makeField({ type, min, max }), 1)).toEqual({
      kind: 'text',
      value: expected,
    });
  });
});

describe('fakeValueFor — date bounds', () => {
  it('keeps the fixed date when inside bounds', () => {
    expect(
      fakeValueFor(makeField({ type: 'date', min: '2025-01-01', max: '2035-12-31' }), 1),
    ).toEqual({ kind: 'text', value: '2030-01-15' });
  });

  it('uses min when fixed date is before min', () => {
    expect(fakeValueFor(makeField({ type: 'date', min: '2031-06-01' }), 1)).toEqual({
      kind: 'text',
      value: '2031-06-01',
    });
  });

  it('uses min when fixed date is after max and min is plausible', () => {
    expect(
      fakeValueFor(makeField({ type: 'date', min: '2020-01-01', max: '2025-12-31' }), 1),
    ).toEqual({ kind: 'text', value: '2020-01-01' });
  });

  it('uses max when fixed date is after max and min is absent', () => {
    expect(fakeValueFor(makeField({ type: 'date', max: '2025-12-31' }), 1)).toEqual({
      kind: 'text',
      value: '2025-12-31',
    });
  });

  it('ignores implausible min values', () => {
    expect(fakeValueFor(makeField({ type: 'date', min: 'today' }), 1)).toEqual({
      kind: 'text',
      value: '2030-01-15',
    });
  });
});

describe('fakeValueFor — plain text keyword matching', () => {
  it.each([
    ['email', 'crashbuddy+2@example.test'],
    ['phone', '+1 555 010 0002'],
    ['mobile', '+1 555 010 0002'],
    ['tel', '+1 555 010 0002'],
    ['username', 'crashbuddy_user2'],
    ['login', 'crashbuddy_user2'],
    ['handle', 'crashbuddy_user2'],
    ['first', 'CrashBuddy'],
    ['given', 'CrashBuddy'],
    ['last', 'Tester'],
    ['surname', 'Tester'],
    ['family', 'Tester'],
    ['name', 'CrashBuddy Tester'],
    ['fullname', 'CrashBuddy Tester'],
    ['company', 'CrashBuddy Labs'],
    ['Company name', 'CrashBuddy Labs'],
    ['City name', 'Testville'],
    ['organization', 'CrashBuddy Labs'],
    ['organisation', 'CrashBuddy Labs'],
    ['city', 'Testville'],
    ['town', 'Testville'],
    ['zip', '12345'],
    ['postal', '12345'],
    ['postcode', '12345'],
    ['address', '1 Test Street'],
    ['street', '1 Test Street'],
    ['country', 'Testland'],
    ['url', 'https://example.test/crashbuddy-2'],
    ['website', 'https://example.test/crashbuddy-2'],
    ['link', 'https://example.test/crashbuddy-2'],
    ['age', '42'],
    ['quantity', '42'],
    ['qty', '42'],
    ['count', '42'],
    ['amount', '42'],
    ['price', '42'],
    ['year', '2030'],
    ['search', 'crashbuddy'],
    ['query', 'crashbuddy'],
    ['keyword', 'crashbuddy'],
    ['subject', 'CrashBuddy test subject 2'],
    ['title', 'CrashBuddy test subject 2'],
    ['message', 'This is a CrashBuddy test message 2.'],
    ['comment', 'This is a CrashBuddy test message 2.'],
    ['description', 'This is a CrashBuddy test message 2.'],
    ['bio', 'This is a CrashBuddy test message 2.'],
    ['note', 'This is a CrashBuddy test message 2.'],
    ['other_field', 'CrashBuddy test 2'],
  ] as const)('matches keyword "%s" -> "%s"', (name, expected) => {
    expect(fakeValueFor(makeField({ name }), 2)).toEqual({ kind: 'text', value: expected });
  });

  it('splits camelCase, snake_case, kebab-case, and matches priority order', () => {
    expect(fakeValueFor(makeField({ name: 'firstName' }), 1)).toEqual({
      kind: 'text',
      value: 'CrashBuddy',
    });
    expect(fakeValueFor(makeField({ name: 'billing_zip' }), 1)).toEqual({
      kind: 'text',
      value: '12345',
    });
    expect(fakeValueFor(makeField({ name: 'user-email' }), 5)).toEqual({
      kind: 'text',
      value: 'crashbuddy+5@example.test',
    });
    expect(fakeValueFor(makeField({ name: 'userURL' }), 5)).toEqual({
      kind: 'text',
      value: 'https://example.test/crashbuddy-5',
    });
    expect(
      fakeValueFor(makeField({ name: 'contact', placeholder: 'Enter your email address' }), 5),
    ).toEqual({
      kind: 'text',
      value: 'crashbuddy+5@example.test',
    });
  });

  it('uses label-only and placeholder-only hints, and works for empty or unknown types', () => {
    expect(fakeValueFor(makeField({ type: '', label: 'Last Name' }), 1)).toEqual({
      kind: 'text',
      value: 'Tester',
    });
    expect(fakeValueFor(makeField({ type: 'custom', placeholder: 'Your City' }), 1)).toEqual({
      kind: 'text',
      value: 'Testville',
    });
  });

  it('requires whole-word token matches so substrings like "rename" do not match "name"', () => {
    expect(fakeValueFor(makeField({ name: 'rename_target' }), 1)).toEqual({
      kind: 'text',
      value: 'CrashBuddy test 1',
    });
  });
});

describe('fakeValueFor — constraints', () => {
  it('truncates text values to positive integer maxLength', () => {
    expect(fakeValueFor(makeField({ name: 'firstName', maxLength: 5 }), 1)).toEqual({
      kind: 'text',
      value: 'Crash',
    });
    expect(fakeValueFor(makeField({ name: 'firstName', maxLength: 0 }), 1)).toEqual({
      kind: 'text',
      value: 'CrashBuddy',
    });
    expect(fakeValueFor(makeField({ name: 'firstName', maxLength: -1 }), 1)).toEqual({
      kind: 'text',
      value: 'CrashBuddy',
    });
  });

  it('skips email and url fields when maxLength is shorter than the value', () => {
    expect(fakeValueFor(makeField({ type: 'email', maxLength: 10 }), 1)).toEqual({
      kind: 'skip',
      reason: 'too short a limit for a valid value',
    });
    expect(fakeValueFor(makeField({ type: 'url', maxLength: 12 }), 1)).toEqual({
      kind: 'skip',
      reason: 'too short a limit for a valid value',
    });
    expect(fakeValueFor(makeField({ name: 'email', maxLength: 10 }), 1)).toEqual({
      kind: 'skip',
      reason: 'too short a limit for a valid value',
    });
  });

  it('checks pattern against the whole value and skips on mismatch', () => {
    expect(fakeValueFor(makeField({ name: 'zip', pattern: '\\d{5}' }), 1)).toEqual({
      kind: 'text',
      value: '12345',
    });
    expect(fakeValueFor(makeField({ name: 'zip', pattern: '[A-Z]{3}' }), 1)).toEqual({
      kind: 'skip',
      reason: 'its pattern cannot be satisfied with fake data',
    });
    expect(fakeValueFor(makeField({ name: 'firstName', pattern: '[A-Z][a-z]+' }), 1)).toEqual({
      kind: 'skip',
      reason: 'its pattern cannot be satisfied with fake data',
    });
  });

  it('treats invalid or empty regex patterns as no pattern', () => {
    expect(fakeValueFor(makeField({ name: 'zip', pattern: '[unclosed' }), 1)).toEqual({
      kind: 'text',
      value: '12345',
    });
    expect(fakeValueFor(makeField({ name: 'zip', pattern: '' }), 1)).toEqual({
      kind: 'text',
      value: '12345',
    });
  });
});

describe('fakeValueFor — determinism, sequence, required, and domain safety', () => {
  it('is deterministic for identical inputs and varies email by sequence', () => {
    const field = makeField({ type: 'email', name: 'contactEmail' });
    const first: FakeValue = fakeValueFor(field, 9);
    const second: FakeValue = fakeValueFor(field, 9);
    expect(first).toEqual(second);
    expect(fakeValueFor(field, 10)).not.toEqual(first);
    expect(first).toEqual({ kind: 'text', value: 'crashbuddy+9@example.test' });
  });

  it('ignores required when choosing values', () => {
    const cases: FormFieldInfo[] = [
      makeField({ name: 'firstName' }),
      makeField({ type: 'checkbox' }),
      makeField({ tag: 'select', type: '', options: ['', 'a'] }),
    ];
    for (const optionalField of cases) {
      const requiredField: FormFieldInfo = { ...optionalField, required: true };
      expect(fakeValueFor(requiredField, 1)).toEqual(fakeValueFor(optionalField, 1));
    }
  });
});
