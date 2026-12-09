import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

export type ProjectPathAnswer =
  { readonly kind: 'path'; readonly path: string } | { readonly kind: 'cancelled' };

export interface ProjectPathPromptOptions {
  readonly input: Readable;
  readonly output: Writable;
}

const QUESTION = '  Where is your project? (press Enter for this folder) ';

/** Removes the quotes that terminals add when a folder is dragged in, and surrounding spaces. */
export function cleanTypedPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/**
 * Asks for the project folder. An empty answer, or input that ends without an answer, means
 * the current folder. Ctrl-C cancels. Reads one line and releases the input stream afterwards.
 */
export function askProjectPath(options: ProjectPathPromptOptions): Promise<ProjectPathAnswer> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: options.input, output: options.output, terminal: false });
    let settled = false;
    const finish = (answer: ProjectPathAnswer): void => {
      if (settled) {
        return;
      }
      settled = true;
      rl.close();
      resolve(answer);
    };

    rl.on('line', (line) => {
      const cleaned = cleanTypedPath(line);
      finish({ kind: 'path', path: cleaned === '' ? '.' : cleaned });
    });
    rl.on('SIGINT', () => {
      finish({ kind: 'cancelled' });
    });
    rl.on('close', () => {
      finish({ kind: 'path', path: '.' });
    });

    options.output.write(QUESTION);
  });
}
