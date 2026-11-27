import { describe, expect, it } from 'vitest';
import { isEnvFileName, parseEnvKeys } from '../src/discovery/env-parser.js';

describe('parseEnvKeys', () => {
  it('never reports lines of an unquoted multi-line PEM block as keys', () => {
    const secretChunk = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsecretchunk=';
    const content = [
      'PRIVATE_KEY=-----BEGIN PRIVATE KEY-----',
      secretChunk,
      'ANOTHERSECRETCHUNK=',
      '-----END PRIVATE KEY-----',
      'AFTER_KEY=1',
    ].join('\n');
    const keys = parseEnvKeys(content);
    expect(keys).toEqual(['PRIVATE_KEY', 'AFTER_KEY']);
    expect(JSON.stringify(keys)).not.toContain('secretchunk');
  });

  it('supports dotenv key grammar and colon syntax', () => {
    expect(parseEnvKeys('app.name=demo\nmy-key=1\nYAML_STYLE: value\nURL=https://x.io')).toEqual([
      'app.name',
      'my-key',
      'YAML_STYLE',
      'URL',
    ]);
  });

  it('handles CR-only line endings', () => {
    expect(parseEnvKeys('A=1\rB=2\rC=3')).toEqual(['A', 'B', 'C']);
  });

  it('tracks multi-line quoted values with CRLF endings', () => {
    expect(parseEnvKeys('A="line1\r\nINNER=leak\r\nend"\r\nB=2')).toEqual(['A', 'B']);
  });
});

describe('isEnvFileName', () => {
  it('only accepts .env and .env.* names', () => {
    expect(isEnvFileName('.env')).toBe(true);
    expect(isEnvFileName('.env.local')).toBe(true);
    expect(isEnvFileName('.envrc')).toBe(false);
    expect(isEnvFileName('.environment')).toBe(false);
  });
});
