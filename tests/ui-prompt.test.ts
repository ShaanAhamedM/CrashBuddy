import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { askProjectPath, cleanTypedPath } from '../src/ui/prompt.js';

function run(text: string | undefined): Promise<Awaited<ReturnType<typeof askProjectPath>>> {
  const input = new PassThrough();
  const output = new PassThrough();
  const answer = askProjectPath({ input, output });
  if (text === undefined) {
    input.end();
  } else {
    input.write(text);
  }
  return answer;
}

describe('askProjectPath', () => {
  it('returns the typed folder', async () => {
    expect(await run('~/my-app\n')).toEqual({ kind: 'path', path: '~/my-app' });
  });

  it('treats Enter and an ended input as the current folder', async () => {
    expect(await run('\n')).toEqual({ kind: 'path', path: '.' });
    expect(await run('   \n')).toEqual({ kind: 'path', path: '.' });
    expect(await run(undefined)).toEqual({ kind: 'path', path: '.' });
  });

  it('strips the quotes a terminal adds when a folder is dragged in', async () => {
    expect(await run('"C:\\Users\\me\\my app"\n')).toEqual({
      kind: 'path',
      path: 'C:\\Users\\me\\my app',
    });
  });

  it('shows the question', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const answer = askProjectPath({ input, output });
    input.write('x\n');
    await answer;
    expect(chunks.join('')).toContain('Where is your project?');
  });
});

describe('cleanTypedPath', () => {
  it('only removes matching outer quotes', () => {
    expect(cleanTypedPath(`'a b'`)).toBe('a b');
    expect(cleanTypedPath(`"a b'`)).toBe(`"a b'`);
    expect(cleanTypedPath('  plain  ')).toBe('plain');
  });
});
