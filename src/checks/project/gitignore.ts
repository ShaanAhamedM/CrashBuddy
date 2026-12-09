import { compareOrdinal } from '../../discovery/fs-utils.js';

const MAX_PATTERN_LENGTH = 500;

export interface GitignoreFileInput {
  readonly dir: string;
  readonly content: string;
}

export interface GitignoreMatcher {
  isIgnored(relPath: string): boolean;
}

type GlobToken =
  | { readonly kind: 'star' }
  | { readonly kind: 'qmark' }
  | { readonly kind: 'lit'; readonly ch: string };

interface PatternSegment {
  readonly isDoubleStar: boolean;
  readonly tokens: readonly GlobToken[];
}

interface ParsedRule {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly segments: readonly PatternSegment[];
}

interface ScopedRules {
  readonly dir: string;
  readonly rules: readonly ParsedRule[];
}

function normalizeDir(dir: string): string {
  const cleaned = dir
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/^(?:\.\/)+/, '');
  return cleaned === '.' ? '' : cleaned;
}

function isEscapedAt(text: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function trimTrailingUnescapedSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ' && !isEscapedAt(line, end - 1)) {
    end -= 1;
  }
  return line.slice(0, end);
}

function tokenizeSegment(rawSegment: string): readonly GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < rawSegment.length; i += 1) {
    const ch = rawSegment[i];
    if (ch === undefined) {
      continue;
    }
    if (ch === '\\' && i + 1 < rawSegment.length) {
      const next = rawSegment[i + 1];
      if (next !== undefined) {
        tokens.push({ kind: 'lit', ch: next });
        i += 1;
        continue;
      }
    }
    if (ch === '*') {
      // Collapse consecutive `*` (including `**` inside a filename segment) to prevent backtracking.
      if (tokens[tokens.length - 1]?.kind !== 'star') {
        tokens.push({ kind: 'star' });
      }
      continue;
    }
    if (ch === '?') {
      tokens.push({ kind: 'qmark' });
      continue;
    }
    tokens.push({ kind: 'lit', ch });
  }
  return tokens;
}

function splitUnescapedSlashes(pattern: string): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === undefined) {
      continue;
    }
    if (ch === '\\' && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      if (next !== undefined) {
        current += `\\${next}`;
        i += 1;
        continue;
      }
    }
    if (ch === '/') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function parseRule(rawLine: string): ParsedRule | undefined {
  const line = trimTrailingUnescapedSpaces(rawLine);
  if (line.length === 0 || line.startsWith('#')) {
    return undefined;
  }

  let pattern = line;
  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  }

  if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
    return undefined;
  }

  let dirOnly = false;
  if (pattern.endsWith('/') && !isEscapedAt(pattern, pattern.length - 1)) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  if (pattern.length === 0) {
    return undefined;
  }

  const rawSegments = splitUnescapedSlashes(pattern);
  const anchored = rawSegments.length > 1;
  const trimmedSegments = anchored && rawSegments[0] === '' ? rawSegments.slice(1) : rawSegments;
  if (trimmedSegments.length === 0 || trimmedSegments.every((seg) => seg === '')) {
    return undefined;
  }

  const segments: PatternSegment[] = [];
  for (const seg of trimmedSegments) {
    if (seg === '') {
      continue;
    }
    const isDoubleStar = seg === '**';
    if (isDoubleStar && segments[segments.length - 1]?.isDoubleStar === true) {
      continue;
    }
    segments.push({
      isDoubleStar,
      tokens: isDoubleStar ? [] : tokenizeSegment(seg),
    });
  }

  if (segments.length === 0) {
    return undefined;
  }

  return { negated, dirOnly, anchored, segments };
}

function matchSegmentTokens(tokens: readonly GlobToken[], text: string): boolean {
  let ti = 0;
  let si = 0;
  let starTokenIdx = -1;
  let starTextIdx = 0;

  while (si < text.length) {
    const tok = tokens[ti];
    if (
      tok !== undefined &&
      (tok.kind === 'qmark' || (tok.kind === 'lit' && tok.ch === text[si]))
    ) {
      ti += 1;
      si += 1;
    } else if (tok !== undefined && tok.kind === 'star') {
      starTokenIdx = ti;
      starTextIdx = si;
      ti += 1;
    } else if (starTokenIdx !== -1) {
      ti = starTokenIdx + 1;
      starTextIdx += 1;
      si = starTextIdx;
    } else {
      return false;
    }
  }

  while (ti < tokens.length && tokens[ti]?.kind === 'star') {
    ti += 1;
  }
  return ti === tokens.length;
}

function matchSegmentsExact(
  patSegs: readonly PatternSegment[],
  pathSegs: readonly string[],
): boolean {
  let pi = 0;
  let si = 0;
  let starPatIdx = -1;
  let starPathIdx = 0;

  while (si < pathSegs.length) {
    const pat = patSegs[pi];
    const seg = pathSegs[si];
    if (
      pat !== undefined &&
      seg !== undefined &&
      !pat.isDoubleStar &&
      matchSegmentTokens(pat.tokens, seg)
    ) {
      pi += 1;
      si += 1;
    } else if (pat !== undefined && pat.isDoubleStar) {
      starPatIdx = pi;
      starPathIdx = si;
      pi += 1;
    } else if (starPatIdx !== -1) {
      pi = starPatIdx + 1;
      starPathIdx += 1;
      si = starPathIdx;
    } else {
      return false;
    }
  }

  while (pi < patSegs.length && patSegs[pi]?.isDoubleStar === true) {
    pi += 1;
  }
  return pi === patSegs.length;
}

function matchAnchoredSegments(
  patSegs: readonly PatternSegment[],
  pathSegs: readonly string[],
): boolean {
  const trailingDoubleStar = patSegs[patSegs.length - 1]?.isDoubleStar === true;
  if (!trailingDoubleStar) {
    return matchSegmentsExact(patSegs, pathSegs);
  }
  // Trailing `/**` matches everything strictly inside the prefix, never the prefix directory itself.
  const prefixPat = patSegs.slice(0, -1);
  for (let prefixLen = 0; prefixLen < pathSegs.length; prefixLen += 1) {
    if (matchSegmentsExact(prefixPat, pathSegs.slice(0, prefixLen))) {
      return true;
    }
  }
  return false;
}

function ruleMatches(rule: ParsedRule, localSegments: readonly string[], isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) {
    return false;
  }
  if (!rule.anchored) {
    const baseName = localSegments[localSegments.length - 1];
    const onlySeg = rule.segments[0];
    if (baseName === undefined || onlySeg === undefined) {
      return false;
    }
    return onlySeg.isDoubleStar || matchSegmentTokens(onlySeg.tokens, baseName);
  }
  return matchAnchoredSegments(rule.segments, localSegments);
}

function pathDepth(dir: string): number {
  if (dir === '') {
    return 0;
  }
  return dir.split('/').length;
}

/**
 * Builds a `.gitignore` matcher supporting root and nested `.gitignore` files, comments,
 * blank lines, `!` negation (last matching rule wins), trailing `/` directories, leading `/`
 * anchoring, `*`, `?`, and `**`.
 */
export function createGitignoreMatcher(files: readonly GitignoreFileInput[]): GitignoreMatcher {
  const scoped: ScopedRules[] = files
    .map((file) => {
      const dir = normalizeDir(file.dir);
      const rules: ParsedRule[] = [];
      for (const line of file.content.split(/\r?\n/)) {
        const parsed = parseRule(line);
        if (parsed !== undefined) {
          rules.push(parsed);
        }
      }
      return { dir, rules };
    })
    .filter((entry) => entry.rules.length > 0)
    .sort((a, b) => pathDepth(a.dir) - pathDepth(b.dir) || compareOrdinal(a.dir, b.dir));

  function evaluateTarget(targetSegments: readonly string[], isDir: boolean): boolean {
    const targetPath = targetSegments.join('/');
    let ignored = false;

    for (const scope of scoped) {
      let localSegments: readonly string[];
      if (scope.dir === '') {
        localSegments = targetSegments;
      } else if (targetPath.startsWith(`${scope.dir}/`)) {
        localSegments = targetPath.slice(scope.dir.length + 1).split('/');
      } else {
        continue;
      }

      for (const rule of scope.rules) {
        if (ruleMatches(rule, localSegments, isDir)) {
          ignored = !rule.negated;
        }
      }
    }

    return ignored;
  }

  return {
    isIgnored(relPath: string): boolean {
      const normalized = relPath
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        .replace(/^(?:\.\/)+/, '');
      const endsWithSlash = normalized.endsWith('/');
      const trimmed = endsWithSlash ? normalized.slice(0, -1) : normalized;
      if (trimmed === '') {
        return false;
      }

      const segments = trimmed.split('/').filter((seg) => seg.length > 0);
      if (segments.length === 0) {
        return false;
      }

      // Evaluate top-down so ignoring any ancestor directory ignores everything inside it.
      for (let i = 1; i < segments.length; i += 1) {
        if (evaluateTarget(segments.slice(0, i), true)) {
          return true;
        }
      }

      return evaluateTarget(segments, endsWithSlash);
    },
  };
}
