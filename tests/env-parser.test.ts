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

  it('keeps following keys when double, single, or backtick quotes are never closed', () => {
    const unclosedDouble = [
      'BROKEN_DOUBLE="unterminated value',
      'NEXT_PUBLIC_SECRET_KEY=still_seen',
      'QUOTED_LATER="properly closed"',
      'AFTER_QUOTED=1',
    ].join('\n');
    expect(parseEnvKeys(unclosedDouble)).toEqual([
      'BROKEN_DOUBLE',
      'NEXT_PUBLIC_SECRET_KEY',
      'QUOTED_LATER',
      'AFTER_QUOTED',
    ]);

    const unclosedSingleAndBacktick = [
      "FIRST='never closed single",
      'SECOND=`never closed backtick',
      'ESCAPED_UNCLOSED="escaped \\" quote only',
      'FINAL_KEY=ok',
    ].join('\r\n');
    expect(parseEnvKeys(unclosedSingleAndBacktick)).toEqual([
      'FIRST',
      'SECOND',
      'ESCAPED_UNCLOSED',
      'FINAL_KEY',
    ]);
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
