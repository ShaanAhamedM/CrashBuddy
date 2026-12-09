import { describe, expect, it } from 'vitest';
import { summarizeStartFailure } from '../src/core/start-generic-server.js';

describe('summarizeStartFailure', () => {
  it('keeps the headline and the most telling line of the output, on one line', () => {
    const message = [
      'start command from crashbuddy.json server exited early before becoming ready (code=1, signal=null).',
      'Recent stderr:',
      "const email = new URLSearchParams(body).get('email');",
      '^^^^^',
      '',
      'SyntaxError: Invalid or unexpected token',
      '    at wrapSafe (node:internal/modules/cjs/loader:1692:18)',
      'Node.js v24.12.0',
    ].join('\n');
    const summary = summarizeStartFailure(message);
    expect(summary).toBe(
      'start command from crashbuddy.json server exited early before becoming ready (code=1, signal=null). Last output: SyntaxError: Invalid or unexpected token',
    );
    expect(summary).not.toContain('\n');
  });

  it('falls back to the last line when nothing looks like an error', () => {
    expect(
      summarizeStartFailure(
        'Timed out waiting for it.\nRecent stderr:\nlistening soon\nstill booting',
      ),
    ).toBe('Timed out waiting for it. Last output: still booting');
  });

  it('works without any output and with an empty message', () => {
    expect(summarizeStartFailure('The program was not found.')).toBe('The program was not found.');
    expect(summarizeStartFailure('')).toBe('The app did not start.');
  });

  it('cuts a very long output line', () => {
    const summary = summarizeStartFailure(`Failed.\nRecent stderr:\nError: ${'x'.repeat(500)}`);
    expect(summary.length).toBeLessThan(260);
  });
});
