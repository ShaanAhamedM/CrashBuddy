import { describe, expect, it } from 'vitest';
import { parseProjectConfig } from '../src/core/project-config.js';
import { MAX_REPLY_LENGTH, MAX_SERVICES } from '../src/services/service-config.js';

function configWith(services: unknown): ReturnType<typeof parseProjectConfig> {
  return parseProjectConfig({ start: 'node server.js', services });
}

function errorFor(services: unknown): string {
  try {
    configWith(services);
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

describe('services setting', () => {
  it('reads a fake service and a proxy', () => {
    const { config, warnings } = configWith([
      { name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL', path: '/v1', reply: { id: 1 } },
      { name: 'database', kind: 'proxy', env: 'DATABASE_URL' },
    ]);
    expect(warnings).toEqual([]);
    expect(config.services).toEqual([
      { kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL', path: '/v1', reply: { id: 1 } },
      { kind: 'proxy', name: 'database', env: 'DATABASE_URL' },
    ]);
  });

  it('is optional, and an empty list is fine', () => {
    expect(parseProjectConfig({ start: 'node server.js' }).config.services).toBeUndefined();
    expect(configWith([]).config.services).toEqual([]);
  });

  it('must be a list of objects', () => {
    expect(errorFor({ name: 'payments' })).toContain('must be a list');
    expect(errorFor(['payments'])).toContain('services[0] must be an object');
  });

  it('refuses more than the allowed number of services', () => {
    const many = Array.from({ length: MAX_SERVICES + 1 }, (_, index) => ({
      name: `svc-${String(index)}`,
      kind: 'proxy',
      env: `SVC_${String(index)}`,
    }));
    expect(errorFor(many)).toContain(`at most ${String(MAX_SERVICES)}`);
  });

  it('needs a known kind', () => {
    expect(errorFor([{ name: 'a', env: 'A_URL' }])).toContain('"kind"');
    expect(errorFor([{ name: 'a', kind: 'database', env: 'A_URL' }])).toContain('"kind"');
  });

  it('needs a name that is safe to show on screen', () => {
    for (const name of [
      undefined,
      '',
      'Payments',
      'pay ments',
      '-lead',
      'x'.repeat(31),
      'a\u001b[31m',
    ]) {
      expect(errorFor([{ name, kind: 'proxy', env: 'A_URL' }])).toContain('"name"');
    }
  });

  it('refuses a name or a variable that is used twice', () => {
    expect(
      errorFor([
        { name: 'a', kind: 'proxy', env: 'A_URL' },
        { name: 'a', kind: 'proxy', env: 'B_URL' },
      ]),
    ).toContain('used twice');
    expect(
      errorFor([
        { name: 'a', kind: 'proxy', env: 'A_URL' },
        { name: 'b', kind: 'fake-api', env: 'A_URL' },
      ]),
    ).toContain('already used');
  });

  it('needs a real variable name, and never PORT or HOST', () => {
    for (const env of [undefined, '', '1BAD', 'has space', 'PORT', 'HOST', 'HOSTNAME']) {
      expect(errorFor([{ name: 'a', kind: 'proxy', env }])).toContain('"env"');
    }
  });

  it('checks the path of a fake service', () => {
    for (const path of ['v1', '//evil', '/a b', '/a?x=1', '/a#b', `/${'x'.repeat(100)}`, 5]) {
      expect(errorFor([{ name: 'a', kind: 'fake-api', env: 'A_URL', path }])).toContain('"path"');
    }
  });

  it('checks the reply of a fake service', () => {
    const tooLong = { text: 'x'.repeat(MAX_REPLY_LENGTH) };
    expect(errorFor([{ name: 'a', kind: 'fake-api', env: 'A_URL', reply: tooLong }])).toContain(
      '"reply"',
    );
    expect(errorFor([{ name: 'a', kind: 'fake-api', env: 'A_URL', reply: [1, 'two', null] }])).toBe(
      '',
    );
  });

  it('warns about settings that do not apply, without echoing their values', () => {
    const { warnings } = configWith([
      { name: 'db', kind: 'proxy', env: 'DATABASE_URL', path: '/v1', secretvalue: 'hunter2' },
    ]);
    expect(warnings).toHaveLength(2);
    expect(warnings.join('\n')).toContain('"path" was ignored');
    expect(warnings.join('\n')).not.toContain('hunter2');
  });

  it('puts the file name in the error so the user knows where to look', () => {
    expect(errorFor('nope')).toMatch(/^crashbuddy\.json: /);
  });
});
