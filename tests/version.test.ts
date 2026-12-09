import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CRASHBUDDY_VERSION } from '../src/core/version.js';

describe('CRASHBUDDY_VERSION', () => {
  it('matches the version in package.json so the CLI and MCP server never report a stale version', async () => {
    const raw = await readFile(resolve(import.meta.dirname, '..', 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    expect(CRASHBUDDY_VERSION).toBe(parsed.version);
  });
});
