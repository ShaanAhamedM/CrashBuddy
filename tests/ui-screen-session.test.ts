import { describe, expect, it, vi } from 'vitest';
import { createScreenSession } from '../src/ui/screen-session.js';
import { writeScrubbedWarning } from '../src/core/warnings.js';

function makeStreams(isTTY: boolean): {
  out: string[];
  err: string[];
  output: Parameters<typeof createScreenSession>[0]['output'];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    output: {
      isTTY,
      columns: 80,
      write: (chunk: string) => {
        out.push(chunk);
        return true;
      },
    },
  };
}

describe('createScreenSession', () => {
  it('holds warnings while the screen is animated and prints them after stop', () => {
    const { out, err, output } = makeStreams(true);
    const session = createScreenSession({
      output,
      errorOutput: { write: (chunk: string) => err.push(chunk) },
      env: { TERM: 'xterm-256color' },
      version: '0.0.0',
      targetInput: '.',
    });

    session.onEvent({ type: 'stage', stage: 'discovery', status: 'start' });
    session.onWarn('first\n');
    writeScrubbedWarning('from a check');
    expect(err).toEqual([]);

    session.stop();
    expect(err.join('')).toContain('first');
    expect(err.join('')).toContain('from a check');
    expect(out.join('')).toContain('\u001b[?25h');

    session.stop();
    writeScrubbedWarning('after stop');
    expect(err.join('').match(/first/g)).toHaveLength(1);
  });

  it('writes warnings straight through when the output is not a terminal', () => {
    const { err, output } = makeStreams(false);
    const session = createScreenSession({
      output,
      errorOutput: { write: (chunk: string) => err.push(chunk) },
      env: {},
      version: '0.0.0',
      targetInput: '.',
    });
    session.onEvent({ type: 'stage', stage: 'discovery', status: 'start' });
    session.onWarn('right away\n');
    expect(err).toEqual(['right away\n']);
    session.stop();
    vi.restoreAllMocks();
  });
});
