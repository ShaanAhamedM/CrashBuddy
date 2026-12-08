import { describe, expect, it } from 'vitest';
import { quoteShellArgIfNeeded } from '../src/core/format-dossier.js';

describe('quoteShellArgIfNeeded', () => {
  describe('on POSIX platforms', () => {
    it('leaves simple arguments unquoted', () => {
      expect(quoteShellArgIfNeeded('test-fixtures/victim-app', 'linux')).toBe(
        'test-fixtures/victim-app',
      );
      expect(quoteShellArgIfNeeded('auth/idor-cross-account', 'darwin')).toBe(
        'auth/idor-cross-account',
      );
    });

    it('single-quotes arguments with spaces and escapes embedded single quotes', () => {
      expect(quoteShellArgIfNeeded('my app/auth.json', 'linux')).toBe("'my app/auth.json'");
      expect(quoteShellArgIfNeeded("it's here", 'linux')).toBe("'it'\\''s here'");
    });

    it('quotes the empty string', () => {
      expect(quoteShellArgIfNeeded('', 'linux')).toBe("''");
    });
  });

  describe('on Windows', () => {
    it('leaves simple arguments unquoted', () => {
      expect(quoteShellArgIfNeeded('auth/idor-cross-account', 'win32')).toBe(
        'auth/idor-cross-account',
      );
    });

    it('double-quotes paths with backslashes or spaces so cmd.exe can read them', () => {
      expect(quoteShellArgIfNeeded('C:\\Users\\Me User\\auth.json', 'win32')).toBe(
        '"C:\\Users\\Me User\\auth.json"',
      );
    });

    it('doubles a trailing backslash so it cannot swallow the closing quote', () => {
      expect(quoteShellArgIfNeeded('C:\\dir with space\\', 'win32')).toBe(
        '"C:\\dir with space\\\\"',
      );
    });

    it('escapes embedded double quotes together with the backslashes before them', () => {
      expect(quoteShellArgIfNeeded('say "hi"', 'win32')).toBe('"say \\"hi\\""');
      expect(quoteShellArgIfNeeded('a\\"b c', 'win32')).toBe('"a\\\\\\"b c"');
    });

    it('falls back to single quotes when double quotes would still expand the value', () => {
      expect(quoteShellArgIfNeeded('C:\\tmp\\$HOME file', 'win32')).toBe("'C:\\tmp\\$HOME file'");
      expect(quoteShellArgIfNeeded('100% done', 'win32')).toBe("'100% done'");
    });

    it('quotes the empty string with double quotes', () => {
      expect(quoteShellArgIfNeeded('', 'win32')).toBe('""');
    });
  });
});
