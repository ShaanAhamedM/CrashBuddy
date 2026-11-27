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

function findClosingQuote(text: string, startIndex: number, quote: QuoteChar): boolean {
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== "'" && ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === quote) {
      return true;
    }
  }
  return false;
}

/** Returns true for file names Next.js treats as env files: `.env` and `.env.*`. */
export function isEnvFileName(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

type ParserState =
  | { readonly mode: 'normal' }
  | { readonly mode: 'quoted'; readonly quote: QuoteChar }
  | { readonly mode: 'pem' };

/**
 * Extracts only variable key names from .env content.
 * Secret values are never stored, returned, or logged. Lines inside multi-line
 * quoted values and unquoted PEM blocks are skipped so that secret material
 * (e.g. base64 key bodies ending in '=') can never be reported as a key name.
 */
export function parseEnvKeys(content: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  let state: ParserState = { mode: 'normal' };

  for (const rawLine of content.split(LINE_SPLIT_RE)) {
    if (state.mode === 'quoted') {
      if (findClosingQuote(rawLine, 0, state.quote)) {
        state = { mode: 'normal' };
      }
      continue;
    }
    if (state.mode === 'pem') {
      if (PEM_END_RE.test(rawLine)) {
        state = { mode: 'normal' };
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
      if (!findClosingQuote(valueStart, 1, firstChar)) {
        state = { mode: 'quoted', quote: firstChar };
      }
    } else if (PEM_BEGIN_RE.test(valueStart) && !PEM_END_RE.test(valueStart)) {
      state = { mode: 'pem' };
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
