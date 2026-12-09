import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildBadgePayload, writeBadgeFile } from '../src/core/badge.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('buildBadgePayload', () => {
  it('uses the shields.io endpoint format', () => {
    expect(buildBadgePayload(92, 'SHIP READY')).toEqual({
      schemaVersion: 1,
      label: 'crashbuddy',
      message: '92/100',
      color: 'brightgreen',
    });
  });

  it('colours by verdict', () => {
    expect(buildBadgePayload(75, 'RISKY').color).toBe('orange');
    expect(buildBadgePayload(30, 'DO NOT SHIP').color).toBe('red');
  });
});

describe('writeBadgeFile', () => {
  it('writes the JSON, creating folders, and gives back the full path', async () => {
    const dir = await createTempDir();
    const target = join(dir, 'out', 'badge.json');
    const written = await writeBadgeFile(target, buildBadgePayload(80, 'RISKY'));
    expect(written).toBe(target);
    const parsed: unknown = JSON.parse(await readFile(target, 'utf8'));
    expect(parsed).toEqual({
      schemaVersion: 1,
      label: 'crashbuddy',
      message: '80/100',
      color: 'orange',
    });
  });

  it('refuses a folder, an empty path and control characters', async () => {
    const dir = await createTempDir();
    await mkdir(join(dir, 'folder'));
    const payload = buildBadgePayload(1, 'DO NOT SHIP');
    await expect(writeBadgeFile(join(dir, 'folder'), payload)).rejects.toThrow(/folder/);
    await expect(writeBadgeFile('  ', payload)).rejects.toThrow(/--badge/);
    await expect(writeBadgeFile('a\u0000b.json', payload)).rejects.toThrow(/--badge/);
  });
});
