import { describe, expect, it } from 'vitest';
import { formatFatalError } from '../src/cli.js';

describe('formatFatalError', () => {
  it('shows only the message and a hint by default', () => {
    const text = formatFatalError(new Error('The folder is empty.'), {});
    expect(text).toContain('crashbuddy: fatal error: The folder is empty.');
    expect(text).toContain('CRASHBUDDY_DEBUG=1');
    expect(text).not.toMatch(/\n\s+at /);
  });

  it('shows the full stack when CRASHBUDDY_DEBUG=1 is set', () => {
    const text = formatFatalError(new Error('The folder is empty.'), { CRASHBUDDY_DEBUG: '1' });
    expect(text).toMatch(/\n\s+at /);
    expect(text).not.toContain('CRASHBUDDY_DEBUG=1');
  });

  it('handles values that are not Error objects', () => {
    expect(formatFatalError('plain text', {})).toContain('crashbuddy: fatal error: plain text');
  });
});
