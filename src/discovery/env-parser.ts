import { join } from 'node:path';
import type { DiscoveredEnvFile } from '../types/discovery.js';
import {
  compareOrdinal,
  listDirectory,
  readTextFile,
  resolveEntryKind,
  type IssueSink,
} from './fs-utils.js';

type QuoteChar = '"' | "'" | '`';

/**
 * Matches `KEY=value`, `export KEY=value`, and dotenv's `KEY: value` syntax.
 * Key characters follow dotenv's own grammar ([\w.-]).
 */
const ENV_ASSIGNMENT_RE = /^(?:export\s+)?([\w.-]+)(?:\s*=|:(?=\s|$))/;
const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]+-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]+-----/;
const LINE_SPLIT_RE = /\r\n|\r|\n/;

function isQuoteChar(ch: string | undefined): ch is QuoteChar {
  return ch === '"' || ch === "'" || ch === '`';
}

function findClosingQuoteIndex(text: string, startIndex: number, quote: QuoteChar): number {
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== "'" && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) {
      return i;
    }
  }
  return -1;
}

function findMultilineClosingLine(
  lines: readonly string[],
  startLine: number,
  quote: QuoteChar,
  noQuoteRemains: Record<QuoteChar, boolean>,
): number {
  if (noQuoteRemains[quote]) {
    return -1;
  }

  for (let j = startLine + 1; j < lines.length; j += 1) {
    const candidate = lines[j];
    if (candidate === undefined) {
      break;
    }
    const closeIndex = findClosingQuoteIndex(candidate, 0, quote);
    if (closeIndex >= 0) {
      const trailing = candidate.slice(closeIndex + 1).trimStart();
      return trailing === '' || trailing.startsWith('#') ? j : -1;
    }
  }

  noQuoteRemains[quote] = true;
  return -1;
}

/** Returns true for file names Next.js treats as env files: `.env` and `.env.*`. */
export function isEnvFileName(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

type ParserMode = 'normal' | 'pem';

/**
 * Extracts only variable key names from .env content.
 * Secret values are never stored, returned, or logged. Lines inside terminated
 * multi-line quoted values and unquoted PEM blocks are skipped so that secret material
 * (e.g. base64 key bodies ending in '=') can never be reported as a key name.
 * Unterminated quotes only affect their own line and never swallow later keys.
 */
export function parseEnvKeys(content: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  const lines = content.split(LINE_SPLIT_RE);
  const noQuoteRemains: Record<QuoteChar, boolean> = { '"': false, "'": false, '`': false };
  let mode: ParserMode = 'normal';

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (rawLine === undefined) {
      continue;
    }

    if (mode === 'pem') {
      if (PEM_END_RE.test(rawLine)) {
        mode = 'normal';
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const match = ENV_ASSIGNMENT_RE.exec(trimmed);
    const key = match?.[1];
    if (match === null || key === undefined) {
      continue;
    }

    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }

    const valueStart = trimmed.slice(match[0].length).trimStart();
    const firstChar = valueStart[0];
    if (isQuoteChar(firstChar)) {
      if (findClosingQuoteIndex(valueStart, 1, firstChar) < 0) {
        const closingLine = findMultilineClosingLine(lines, i, firstChar, noQuoteRemains);
        if (closingLine >= 0) {
          i = closingLine;
        }
      }
    } else if (PEM_BEGIN_RE.test(valueStart) && !PEM_END_RE.test(valueStart)) {
      mode = 'pem';
    }
  }

  return keys;
}

/**
 * Scans top-level `.env` / `.env.*` files (including symlinked ones) in rootDir and
 * extracts variable key names only. Unreadable files are recorded in issues.
 */
export async function scanEnvFiles(
  rootDir: string,
  issues: IssueSink,
): Promise<DiscoveredEnvFile[]> {
  const entries = await listDirectory(rootDir, issues, false);

  const envFileNames: string[] = [];
  for (const entry of entries) {
    if (!isEnvFileName(entry.name)) {
      continue;
    }
    const kind = await resolveEntryKind(entry, join(rootDir, entry.name), issues);
    if (kind === 'file') {
      envFileNames.push(entry.name);
    }
  }
  envFileNames.sort(compareOrdinal);

  const results: DiscoveredEnvFile[] = [];
  for (const fileName of envFileNames) {
    const content = await readTextFile(join(rootDir, fileName), issues, true);
    if (content === undefined) {
      continue;
    }
    results.push({
      filePath: fileName,
      keys: parseEnvKeys(content),
    });
  }

  return results;
}
