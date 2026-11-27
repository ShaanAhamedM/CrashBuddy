import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { DiscoveredEnvFile } from '../types/discovery.js';
import { isFsNotFoundError, readTextFileSafe } from './fs-utils.js';

type QuoteChar = '"' | "'" | '`';

const ENV_ASSIGNMENT_RE = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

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

/**
 * Extracts only variable key names from .env content.
 * Secret values are never stored, returned, or logged.
 */
export function parseEnvKeys(content: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  let activeQuote: QuoteChar | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    if (activeQuote !== null) {
      if (findClosingQuote(rawLine, 0, activeQuote)) {
        activeQuote = null;
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (trimmed === '' || trimmed.startsWith('#')) {
      continue;
    }

    const match = ENV_ASSIGNMENT_RE.exec(trimmed);
    const key = match?.[1];
    const rawValue = match?.[2];
    if (key === undefined || rawValue === undefined) {
      continue;
    }

    if (!seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }

    const trimmedValue = rawValue.trimStart();
    const firstChar = trimmedValue[0];
    if (isQuoteChar(firstChar) && !findClosingQuote(trimmedValue, 1, firstChar)) {
      activeQuote = firstChar;
    }
  }

  return keys;
}

/** Scans top-level .env* files in rootDir and extracts variable key names only. */
export async function scanEnvFiles(rootDir: string): Promise<DiscoveredEnvFile[]> {
  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch (error: unknown) {
    if (isFsNotFoundError(error)) {
      return [];
    }
    throw error;
  }

  const envFileNames = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith('.env'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const results: DiscoveredEnvFile[] = [];
  for (const fileName of envFileNames) {
    const content = await readTextFileSafe(join(rootDir, fileName));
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
