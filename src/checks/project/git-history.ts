import { spawnManagedProcess } from '../../harness/process-tree.js';

/** One line a commit added to a file. */
export interface AddedLine {
  readonly commit: string;
  readonly path: string;
  readonly text: string;
}

export interface ReadHistoryOptions {
  readonly dir: string;
  readonly maxCommits: number;
  /** Stop reading after this many bytes of git output. */
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onLine: (line: AddedLine) => void;
}

export type ReadHistoryOutcome =
  | { readonly ok: true; readonly commits: number; readonly truncated: boolean }
  | { readonly ok: false; readonly reason: string };

const COMMIT_MARK = '\u0001commit ';

/**
 * Reads every line the recent commits of all branches added, newest commit first, by running
 * `git log -p`. Git is started directly, never through a shell. It only reads, and it never asks
 * for a password. A repository that cannot be read gives `ok: false` with a short reason.
 */
export async function readAddedLines(options: ReadHistoryOptions): Promise<ReadHistoryOutcome> {
  const args = [
    '-c',
    'core.quotepath=false',
    'log',
    '--all',
    '--no-color',
    '--no-ext-diff',
    '--no-textconv',
    '--no-renames',
    '--diff-filter=AM',
    '-U0',
    `--max-count=${String(options.maxCommits)}`,
    `--format=%x01commit %h`,
    '-p',
  ];
  let commits = 0;
  let totalBytes = 0;
  let truncated = false;
  let currentCommit = '';
  let currentPath: string | undefined;
  let pending = '';
  let stderrText = '';

  const readLine = (line: string): void => {
    if (line.startsWith(COMMIT_MARK)) {
      currentCommit = line.slice(COMMIT_MARK.length).trim();
      currentPath = undefined;
      commits += 1;
    } else if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      currentPath = target.startsWith('b/') && !target.startsWith('"') ? target.slice(2) : undefined;
    } else if (line.startsWith('+') && currentPath !== undefined) {
      options.onLine({ commit: currentCommit, path: currentPath, text: line.slice(1) });
    }
  };

  const processRef: { stop?: () => Promise<void> } = {};
  const onData = (chunk: Buffer): void => {
    totalBytes += chunk.length;
    if (totalBytes > options.maxBytes) {
      truncated = true;
      void processRef.stop?.();
      return;
    }
    pending += chunk.toString('utf8');
    let newline = pending.indexOf('\n');
    while (newline !== -1) {
      readLine(pending.slice(0, newline).replace(/\r$/, ''));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf('\n');
    }
  };

  const managed = spawnManagedProcess('git', args, {
    cwd: options.dir,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_PAGER: 'cat',
    },
    onStdout: onData,
    onStderr: (chunk) => {
      if (stderrText.length < 400) {
        stderrText += chunk.toString('utf8');
      }
    },
  });
  processRef.stop = () => managed.stop();

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    truncated = true;
    void managed.stop();
  }, options.timeoutMs);
  const onAbort = (): void => {
    void managed.stop();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const exit = await managed.closePromise;
    if (pending !== '') {
      readLine(pending);
    }
    if (exit.error !== undefined) {
      const code = 'code' in exit.error ? String(exit.error.code) : '';
      return {
        ok: false,
        reason: code === 'ENOENT' ? 'git is not installed' : 'git could not be started',
      };
    }
    if (options.signal?.aborted === true) {
      return { ok: false, reason: 'the audit was cancelled' };
    }
    if (!truncated && !timedOut && exit.code !== 0) {
      const detail = /not a git repository/i.test(stderrText)
        ? 'this folder is not a git repository'
        : /dubious ownership|safe\.directory/i.test(stderrText)
          ? 'git does not trust this folder (safe.directory)'
          : 'git could not read the history';
      return { ok: false, reason: detail };
    }
    return { ok: true, commits, truncated: truncated || commits >= options.maxCommits };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
    await managed.stop();
  }
}
