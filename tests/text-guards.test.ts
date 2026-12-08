import { describe, expect, it } from 'vitest';
import { hasControlChar } from '../src/core/text-guards.js';

describe('hasControlChar', () => {
  it('returns false for empty strings, printable ASCII, spaces, and non-ASCII Unicode', () => {
    expect(hasControlChar('')).toBe(false);
    expect(hasControlChar('hello world /api/users?id=123')).toBe(false);
    expect(hasControlChar(' ~!@#$%^&*()_+-={}[]|:;"\'<>,.?/')).toBe(false);
    expect(hasControlChar('\u0020')).toBe(false);
    expect(hasControlChar('\u007e')).toBe(false);
    // Preserves exact ASCII C0/DEL boundary (C1 control 0x80 and higher are not matched).
    expect(hasControlChar('\u0080')).toBe(false);
    expect(hasControlChar('café 日本語 🚀')).toBe(false);
  });

  it('returns true for every C0 control character (0x00..0x1f) and DEL (0x7f)', () => {
    for (let code = 0x00; code <= 0x1f; code += 1) {
      expect(hasControlChar(`prefix${String.fromCharCode(code)}suffix`), `code 0x${code.toString(16)}`).toBe(
        true,
      );
    }
    expect(hasControlChar('abc\u007fdef')).toBe(true);
    expect(hasControlChar('\0')).toBe(true);
    expect(hasControlChar('line1\r\nline2')).toBe(true);
    expect(hasControlChar('\u001b[31mred')).toBe(true);
  });
});
