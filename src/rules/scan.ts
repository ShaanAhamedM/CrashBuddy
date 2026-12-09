import { compareOrdinal } from '../discovery/fs-utils.js';
import type { CheckContext } from '../types/check.js';
import {
  forEachBoundedFile,
  isLockfile,
  isMinifiedOrMapFile,
  splitLines,
} from '../checks/project/project-files.js';
import type { CompiledRule } from './rule-types.js';

/** A line holding this word, or the line above it, is never reported. */
export const IGNORE_MARKER = 'crashbuddy-ignore';

/** Lines longer than this are skipped: they are almost always minified or generated code. */
export const MAX_LINE_LENGTH = 500;

/** Most hits kept per rule. Reports only show a few, so more would just use memory. */
export const MAX_HITS_PER_RULE = 200;

const SKIPPED_FOLDERS: ReadonlySet<string> = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'e2e',
  'fixtures',
  '__fixtures__',
  'test-fixtures',
  'mocks',
  '__mocks__',
  'example',
  'examples',
  'sample',
  'samples',
  'demo',
  'demos',
  'docs',
  'doc',
  'migrations',
]);

const TEST_FILE_RE =
  /(?:\.(?:test|spec)\.[a-z0-9]+$|_test\.(?:go|py|rb)$|(?:^|\/)test_[^/]+\.py$|tests?\.cs$)/;

/** Test, example and documentation files, where risky-looking code is normal. */
export function isSkippedRulePath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const segments = lower.split('/');
  const folders = segments.slice(0, -1);
  return folders.some((folder) => SKIPPED_FOLDERS.has(folder)) || TEST_FILE_RE.test(lower);
}

const C_LIKE = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.java', '.go', '.cs', '.php'];
const HASH = ['.py', '.rb', '.yml', '.yaml', '.tf', '.conf', '.sh', '.toml', '.ini', '.php'];

/** True for a line that is only a comment, judged by the file type. `trimmed` has no edge spaces. */
export function isCommentLine(trimmed: string, relPath: string): boolean {
  const lower = relPath.toLowerCase();
  const endsWithAny = (endings: readonly string[]): boolean =>
    endings.some((ending) => lower.endsWith(ending));
  if (endsWithAny(C_LIKE) && /^(?:\/\/|\/\*|\*)/.test(trimmed)) {
    return true;
  }
  if ((endsWithAny(HASH) || lower.endsWith('dockerfile')) && trimmed.startsWith('#')) {
    return true;
  }
  if (lower.endsWith('.sql') && trimmed.startsWith('--')) {
    return true;
  }
  if (/\.(?:html?|ejs|hbs|erb|vue)$/.test(lower) && trimmed.startsWith('<!--')) {
    return true;
  }
  return lower.endsWith('.blade.php') && trimmed.startsWith('{{--');
}

/** File types where a match inside a quoted string or a trailing comment is not real code. */
const LINE_COMMENT_TOKEN: ReadonlyMap<string, '//' | '#'> = new Map([
  ['.js', '//'],
  ['.jsx', '//'],
  ['.mjs', '//'],
  ['.cjs', '//'],
  ['.ts', '//'],
  ['.tsx', '//'],
  ['.java', '//'],
  ['.go', '//'],
  ['.cs', '//'],
  ['.py', '#'],
  ['.rb', '#'],
]);

function commentTokenFor(relPath: string): '//' | '#' | undefined {
  const dot = relPath.lastIndexOf('.');
  return dot === -1 ? undefined : LINE_COMMENT_TOKEN.get(relPath.slice(dot).toLowerCase());
}

/**
 * True when `index` is real code on this line: not inside a quoted string and not after a trailing
 * comment. Only judged for languages in the table above. Everywhere else every match counts, because
 * HTML, PHP and config files mix text and code and a guess would hide real problems.
 */
export function isLiveCode(line: string, index: number, relPath: string): boolean {
  const commentToken = commentTokenFor(relPath);
  if (commentToken === undefined) {
    return true;
  }
  let quote: string | undefined;
  for (let position = 0; position < index; position += 1) {
    const char = line[position];
    if (quote !== undefined) {
      if (char === '\\') {
        position += 1;
      } else if (char === quote) {
        quote = undefined;
      }
    } else if (char === '"' || char === "'" || char === '`') {
      quote = char;
    } else if (line.startsWith(commentToken, position)) {
      return false;
    }
  }
  return quote === undefined;
}

function hasLiveMatch(pattern: RegExp, line: string, relPath: string): boolean {
  pattern.lastIndex = 0;
  let match = pattern.exec(line);
  while (match !== null) {
    if (isLiveCode(line, match.index, relPath)) {
      return true;
    }
    if (match[0] === '') {
      pattern.lastIndex += 1;
    }
    match = pattern.exec(line);
  }
  return false;
}

/** Line numbers (1-based) where `compiled` finds its problem in one file's text. */
export function scanContent(compiled: CompiledRule, relPath: string, content: string): number[] {
  if (compiled.requiresInFile !== undefined && !compiled.requiresInFile.test(content)) {
    return [];
  }
  if (compiled.unlessInFile?.test(content) === true) {
    return [];
  }
  const lines = splitLines(content);
  const window = compiled.rule.window ?? 0;
  const hits: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.length > MAX_LINE_LENGTH || !hasLiveMatch(compiled.scanPattern, line, relPath)) {
      continue;
    }
    if (isCommentLine(line.trim(), relPath)) {
      continue;
    }
    if (line.includes(IGNORE_MARKER) || (lines[index - 1] ?? '').includes(IGNORE_MARKER)) {
      continue;
    }
    if (compiled.unless !== undefined) {
      const reach = lines.slice(index, index + 1 + window).join('\n');
      if (compiled.unless.test(reach)) {
        continue;
      }
    }
    hits.push(index + 1);
    if (hits.length >= MAX_HITS_PER_RULE) {
      break;
    }
  }
  return hits;
}

function appliesToPath(compiled: CompiledRule, lowerPath: string): boolean {
  return compiled.rule.files.some((ending) => lowerPath.endsWith(ending));
}

function isReadableCandidate(relPath: string): boolean {
  return !isSkippedRulePath(relPath) && !isLockfile(relPath) && !isMinifiedOrMapFile(relPath);
}

/** True when the project has at least one file this rule would read. Costs no file reads. */
export function ruleAppliesToProject(
  compiled: CompiledRule,
  projectFiles: readonly string[],
): boolean {
  return projectFiles.some(
    (relPath) => appliesToPath(compiled, relPath.toLowerCase()) && isReadableCandidate(relPath),
  );
}

export interface RuleHit {
  readonly relPath: string;
  readonly line: number;
}

export interface RuleScan {
  /** Hits per check id, in file and line order. */
  readonly hits: ReadonlyMap<string, readonly RuleHit[]>;
  /** How many files each rule read, per check id. */
  readonly filesRead: ReadonlyMap<string, number>;
  /** True when the project had more files than were read. */
  readonly partial: boolean;
}

/** Reads every file that some rule applies to once, and runs all rules that apply to it. */
export async function runRuleScan(
  ctx: CheckContext,
  rules: readonly CompiledRule[],
): Promise<RuleScan> {
  const candidates = ctx.discovery.projectFiles
    .filter((relPath) => {
      const lower = relPath.toLowerCase();
      return isReadableCandidate(relPath) && rules.some((rule) => appliesToPath(rule, lower));
    })
    .sort(compareOrdinal);

  const hits = new Map<string, RuleHit[]>();
  const filesRead = new Map<string, number>();
  const summary = await forEachBoundedFile(ctx, candidates, ({ relPath, content }) => {
    const lower = relPath.toLowerCase();
    for (const compiled of rules) {
      if (!appliesToPath(compiled, lower)) {
        continue;
      }
      filesRead.set(compiled.checkId, (filesRead.get(compiled.checkId) ?? 0) + 1);
      const lineNumbers = scanContent(compiled, relPath, content);
      if (lineNumbers.length === 0) {
        continue;
      }
      const list = hits.get(compiled.checkId) ?? [];
      for (const line of lineNumbers) {
        if (list.length < MAX_HITS_PER_RULE) {
          list.push({ relPath, line });
        }
      }
      hits.set(compiled.checkId, list);
    }
  });
  return { hits, filesRead, partial: summary.partial };
}

const scanCache = new WeakMap<object, WeakMap<readonly CompiledRule[], Promise<RuleScan>>>();

/**
 * The rule scan for this audit. The first rule check to ask runs it, and the others share the
 * answer, so the project is read once however many rules there are.
 */
export function getRuleScan(ctx: CheckContext, rules: readonly CompiledRule[]): Promise<RuleScan> {
  // One scan per rule list: the built-in rules and a project's own rules are separate lists.
  let perList = scanCache.get(ctx.discovery);
  if (perList === undefined) {
    perList = new WeakMap();
    scanCache.set(ctx.discovery, perList);
  }
  const cached = perList.get(rules);
  if (cached !== undefined) {
    return cached;
  }
  const started = runRuleScan(ctx, rules);
  perList.set(rules, started);
  // A cancelled or failed scan must not poison the next audit of the same discovery object.
  const lists = perList;
  started.catch(() => {
    lists.delete(rules);
  });
  return started;
}
