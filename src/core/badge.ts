import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { getFsErrorCode } from '../discovery/fs-utils.js';
import { hasControlChar } from './text-guards.js';
import { sanitizeForTerminal } from './terminal-text.js';
import type { LaunchVerdictTier } from './survival-score.js';

/**
 * The JSON that shields.io reads for an "endpoint" badge
 * (https://shields.io/badges/endpoint-badge). Publish the file anywhere that serves JSON, such as a
 * gist or GitHub Pages, and point a badge at it.
 */
export interface BadgePayload {
  readonly schemaVersion: 1;
  readonly label: string;
  readonly message: string;
  readonly color: string;
}

const COLOR_BY_VERDICT: Readonly<Record<LaunchVerdictTier, string>> = {
  'SHIP READY': 'brightgreen',
  RISKY: 'orange',
  'DO NOT SHIP': 'red',
};

export function buildBadgePayload(score: number, verdict: LaunchVerdictTier): BadgePayload {
  return {
    schemaVersion: 1,
    label: 'crashbuddy',
    message: `${String(score)}/100`,
    color: COLOR_BY_VERDICT[verdict],
  };
}

/** Writes the badge JSON, creating folders as needed. Returns the full path written. */
export async function writeBadgeFile(filePath: string, payload: BadgePayload): Promise<string> {
  if (hasControlChar(filePath) || filePath.trim() === '') {
    throw new Error('--badge needs a file path without control characters.');
  }
  const resolvedPath = resolve(filePath.trim());
  try {
    const existing = await stat(resolvedPath);
    if (existing.isDirectory()) {
      throw new Error(
        `--badge path "${sanitizeForTerminal(resolvedPath)}" is a folder; give a file path.`,
      );
    }
  } catch (statError: unknown) {
    if (getFsErrorCode(statError) !== 'ENOENT') {
      throw statError;
    }
  }
  try {
    await mkdir(dirname(resolvedPath), { recursive: true });
    await writeFile(resolvedPath, `${JSON.stringify(payload)}\n`, 'utf8');
  } catch (writeError: unknown) {
    const code = getFsErrorCode(writeError) ?? 'WRITE_ERROR';
    throw new Error(
      `Failed to write the badge file "${sanitizeForTerminal(resolvedPath)}" (${sanitizeForTerminal(code)}).`,
      { cause: writeError },
    );
  }
  return resolvedPath;
}
