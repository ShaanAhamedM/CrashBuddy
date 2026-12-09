import { readFile, stat } from 'node:fs/promises';
import { MAX_SOURCE_FILE_BYTES } from '../discovery/fs-utils.js';

export type OptionalJsonFile =
  { readonly found: false } | { readonly found: true; readonly value: unknown };

function isMissingFileError(error: unknown): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

/**
 * Reads a small JSON file a user may or may not have written (`crashbuddy.json`,
 * `crashbuddy.journeys.json`). A missing file is fine. A file that exists but cannot be used
 * throws an Error whose message starts with `label` and says what to fix, because silently
 * ignoring something the user wrote would be worse than stopping.
 */
export async function readOptionalJsonFile(
  filePath: string,
  label: string,
): Promise<OptionalJsonFile> {
  let text: string;
  try {
    const stats = await stat(filePath);
    if (!stats.isFile()) {
      return { found: false };
    }
    if (stats.size > MAX_SOURCE_FILE_BYTES) {
      throw new Error(`${label}: the file is larger than 1 MB.`);
    }
    text = await readFile(filePath, 'utf8');
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      return { found: false };
    }
    if (error instanceof Error && error.message.startsWith(`${label}:`)) {
      throw error;
    }
    throw new Error(`${label}: the file could not be read (check its permissions).`, {
      cause: error,
    });
  }

  try {
    return { found: true, value: JSON.parse(text) as unknown };
  } catch (error: unknown) {
    throw new Error(`${label}: the file is not valid JSON.`, { cause: error });
  }
}
