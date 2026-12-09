import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { throwIfAborted } from '../../core/abort.js';
import { readTextFile, type IssueSink } from '../../discovery/fs-utils.js';
import { isSkippedRulePath } from '../../rules/scan.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { scanTextForSecrets } from '../browser/secret-scanner.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import { readAddedLines, type ReadHistoryOptions } from './git-history.js';
import {
  getBaseName,
  isEnvTemplateName,
  isLockfile,
  isMinifiedOrMapFile,
  iterateLines,
  makePassResult,
  makeSkippedResult,
} from './project-files.js';

const CHECK_ID = 'config/secrets-in-git-history';

/** Newest commits to read. Older history is left alone, so a huge repository stays quick. */
export const MAX_HISTORY_COMMITS = 1000;
const MAX_HISTORY_BYTES = 40 * 1024 * 1024;
const HISTORY_TIMEOUT_MS = 60_000;
const MAX_LINE_LENGTH = 5000;
const MAX_FILES_CHECKED_AGAINST_TREE = 200;

interface HistoryFinding {
  readonly path: string;
  readonly kind: string;
  readonly redacted: string;
  readonly commit: string;
}

function keyOf(path: string, kind: string, redacted: string): string {
  return `${path}\u0000${kind}\u0000${redacted}`;
}

function shouldReadPath(path: string): boolean {
  return (
    !isLockfile(path) &&
    !isMinifiedOrMapFile(path) &&
    !isEnvTemplateName(getBaseName(path)) &&
    !isSkippedRulePath(path)
  );
}

async function secretsInCurrentFile(
  rootDir: string,
  path: string,
  signal: AbortSignal | undefined,
): Promise<Set<string>> {
  const found = new Set<string>();
  const issues: IssueSink = [];
  const content = await readTextFile(join(rootDir, path), issues);
  if (content === undefined) {
    return found;
  }
  iterateLines(content, (line) => {
    throwIfAborted(signal);
    if (line.length > MAX_LINE_LENGTH) {
      return;
    }
    for (const secret of scanTextForSecrets(line, path)) {
      found.add(keyOf(path, secret.kind, secret.redacted));
    }
  });
  return found;
}

/** Test hook: lets a test read less history without waiting for 1000 commits. */
export interface HistoryCheckOverrides {
  readonly maxCommits?: number;
  readonly readLines?: (options: ReadHistoryOptions) => ReturnType<typeof readAddedLines>;
}

export function makeSecretsInGitHistoryCheck(overrides: HistoryCheckOverrides = {}): CheckPlugin {
  const readLines = overrides.readLines ?? readAddedLines;
  const maxCommits = overrides.maxCommits ?? MAX_HISTORY_COMMITS;
  return {
    id: CHECK_ID,
    name: 'Secrets left in git history',
    category: 'config',
    description:
      'Reads recent git history for API keys, tokens and passwords that were added and later deleted, which stay readable to anyone with the repository.',
    requiresServer: false,
    appliesTo: (ctx: CheckContext): boolean => existsSync(join(ctx.targetPath, '.git')),
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      if (!existsSync(join(ctx.targetPath, '.git'))) {
        return makeSkippedResult(CHECK_ID, startedAt, 'this folder is not a git repository');
      }

      const seen = new Map<string, HistoryFinding>();
      const outcome = await readLines({
        dir: ctx.targetPath,
        maxCommits,
        maxBytes: MAX_HISTORY_BYTES,
        timeoutMs: HISTORY_TIMEOUT_MS,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        onLine: ({ commit, path, text }) => {
          if (text.length > MAX_LINE_LENGTH || !shouldReadPath(path)) {
            return;
          }
          for (const secret of scanTextForSecrets(text, path)) {
            // The same key added in many commits is one finding. Newest commit first, so the first
            // sighting is the most recent one.
            const key = keyOf(path, secret.kind, secret.redacted);
            if (!seen.has(key)) {
              seen.set(key, { path, kind: secret.kind, redacted: secret.redacted, commit });
            }
          }
        },
      });
      throwIfAborted(ctx.signal);
      if (!outcome.ok) {
        return makeSkippedResult(CHECK_ID, startedAt, outcome.reason);
      }

      // A key that is still in the current files is already reported by config/hardcoded-secrets.
      // Here we report the ones that were deleted but are still in the history.
      const paths = Array.from(new Set(Array.from(seen.values(), (finding) => finding.path)));
      const stillThere = new Set<string>();
      for (const path of paths.slice(0, MAX_FILES_CHECKED_AGAINST_TREE)) {
        for (const key of await secretsInCurrentFile(ctx.targetPath, path, ctx.signal)) {
          stillThere.add(key);
        }
      }
      const removed = Array.from(seen.entries())
        .filter(([key]) => !stillThere.has(key))
        .map(([, finding]) => finding);
      const stillInFiles = seen.size - removed.length;

      const notes: string[] = [];
      if (outcome.truncated) {
        notes.push(`Only the newest ${String(maxCommits)} commits were read.`);
      }
      if (stillInFiles > 0) {
        notes.push(
          `${String(stillInFiles)} more secret(s) are still in your files and are reported by config/hardcoded-secrets.`,
        );
      }

      if (removed.length === 0) {
        return makePassResult(
          CHECK_ID,
          startedAt,
          'No deleted secrets found in the git history.',
          [`Read ${String(outcome.commits)} commit(s).`, ...notes].join('\n'),
        );
      }

      const findings: ProjectFinding[] = removed.map((finding) => ({
        relPath: finding.path,
        line: 1,
        severity: 'high',
        message: `${finding.path}  ${finding.kind} (${finding.redacted}) was added in commit ${finding.commit} and is still in the history`,
      }));
      return {
        ...buildFailResult(findings, {
          id: CHECK_ID,
          startedAt,
          summary: `Found ${String(removed.length)} secret(s) in the git history that were deleted from the files.`,
          fixHint:
            'Treat each one as leaked: rotate the key or password now, because deleting it from the files does not remove it from the history. Then, if the repository is shared, clean the history (git filter-repo or BFG) before publishing it.',
          partial: outcome.truncated,
          extraNotes: notes,
        }),
        // Line numbers from history do not match the current file, so only the files are listed.
        locations: Array.from(new Set(removed.map((finding) => finding.path)))
          .slice(0, 10)
          .map((file) => ({ file })),
      };
    },
  };
}

export const secretsInGitHistoryCheck: CheckPlugin = makeSecretsInGitHistoryCheck();
