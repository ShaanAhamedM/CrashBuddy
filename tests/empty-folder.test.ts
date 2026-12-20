import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { folderHasAnyFile, runAudit } from '../src/core/audit-runner.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('a folder with nothing in it', () => {
  it('sees a file even when it sits deep inside folders', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, { 'site/js/app.js': 'console.log(1);' });
    expect(await folderHasAnyFile(root)).toBe(true);
  });

  it('calls a folder of only empty folders empty', async () => {
    const root = await createTempDir();
    await mkdir(join(root, 'css'));
    await mkdir(join(root, 'js', 'lib'), { recursive: true });
    expect(await folderHasAnyFile(root)).toBe(false);
  });

  it('refuses to score an empty folder instead of calling it ship ready', async () => {
    const root = await createTempDir();
    await mkdir(join(root, 'projects'));
    await expect(runAudit({ targetDir: root, server: false, browser: false })).rejects.toThrow(
      /has no files in it, so there is nothing to test/,
    );
  });
});
