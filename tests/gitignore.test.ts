import { afterEach, describe, expect, it } from 'vitest';
import { createGitignoreMatcher } from '../src/checks/project/gitignore.js';
import {
  forEachBoundedFile,
  formatCappedEvidence,
  isComposeFileName,
  isDockerfileName,
  isLockfile,
  isMinifiedOrMapFile,
  isRealEnvFileName,
  iterateLines,
  splitLines,
} from '../src/checks/project/project-files.js';
import type { CheckContext } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('createGitignoreMatcher', () => {
  it('ignores comments and blank lines while supporting escaped # and !', () => {
    const matcher = createGitignoreMatcher([
      {
        dir: '',
        content: [
          '# a comment',
          '   ',
          '',
          '\\#hashfile',
          '\\!bangfile',
          '.env',
        ].join('\r\n'),
      },
    ]);

    expect(matcher.isIgnored('# a comment')).toBe(false);
    expect(matcher.isIgnored('#hashfile')).toBe(true);
    expect(matcher.isIgnored('!bangfile')).toBe(true);
    expect(matcher.isIgnored('.env')).toBe(true);
    expect(matcher.isIgnored('README.md')).toBe(false);
  });

  it('supports ! negation where the last matching rule wins and parent dir exclusion dominates', () => {
    const matcher = createGitignoreMatcher([
      {
        dir: '',
        content: [
          '*.env',
          '.env*',
          '!.env.example',
          'logs/',
          '!logs/keep.log',
        ].join('\n'),
      },
    ]);

    expect(matcher.isIgnored('.env')).toBe(true);
    expect(matcher.isIgnored('.env.local')).toBe(true);
    expect(matcher.isIgnored('prod.env')).toBe(true);
    expect(matcher.isIgnored('.env.example')).toBe(false);
    expect(matcher.isIgnored('apps/web/.env.example')).toBe(false);
    // Once a parent directory (`logs/`) is ignored, a negated child rule cannot re-include it.
    expect(matcher.isIgnored('logs/keep.log')).toBe(true);
  });

  it('handles trailing / directory-only patterns and leading / anchoring', () => {
    const matcher = createGitignoreMatcher([
      {
        dir: '',
        content: [
          '/.env',
          'node_modules/',
          'config/local.json',
        ].join('\n'),
      },
    ]);

    expect(matcher.isIgnored('.env')).toBe(true);
    expect(matcher.isIgnored('./.env')).toBe(true);
    expect(matcher.isIgnored('apps/api/.env')).toBe(false);

    expect(matcher.isIgnored('node_modules')).toBe(false);
    expect(matcher.isIgnored('node_modules/')).toBe(true);
    expect(matcher.isIgnored('node_modules/pkg/index.js')).toBe(true);
    expect(matcher.isIgnored('packages/web/node_modules/x')).toBe(true);

    expect(matcher.isIgnored('config/local.json')).toBe(true);
    expect(matcher.isIgnored('sub/config/local.json')).toBe(false);
  });

  it('supports *, ?, and ** globs including leading, middle, and trailing **', () => {
    const matcher = createGitignoreMatcher([
      {
        dir: '',
        content: [
          '**/*.secret',
          'a/**/z.txt',
          'build/**',
          'file-?.txt',
        ].join('\n'),
      },
    ]);

    expect(matcher.isIgnored('app.secret')).toBe(true);
    expect(matcher.isIgnored('deep/nested/app.secret')).toBe(true);
    expect(matcher.isIgnored('a/z.txt')).toBe(true);
    expect(matcher.isIgnored('a/b/c/z.txt')).toBe(true);
    expect(matcher.isIgnored('build/out.js')).toBe(true);
    expect(matcher.isIgnored('build/sub/out.js')).toBe(true);
    expect(matcher.isIgnored('build')).toBe(false);
    expect(matcher.isIgnored('file-1.txt')).toBe(true);
    expect(matcher.isIgnored('file-12.txt')).toBe(false);
  });

  it('applies nested .gitignore files relative to their folder', () => {
    const matcher = createGitignoreMatcher([
      { dir: '', content: '.env*\n' },
      { dir: './apps/web', content: '!.env.local\nsecrets/\n' },
    ]);

    expect(matcher.isIgnored('.env.local')).toBe(true);
    expect(matcher.isIgnored('apps/api/.env.local')).toBe(true);
    expect(matcher.isIgnored('apps/web/.env.local')).toBe(false);
    expect(matcher.isIgnored('apps/web/secrets/key.pem')).toBe(true);
    expect(matcher.isIgnored('secrets/key.pem')).toBe(false);
  });

  it('treats regex metacharacters literally and skips patterns longer than 500 characters', () => {
    const overlong = 'a'.repeat(501);
    const matcher = createGitignoreMatcher([
      {
        dir: '',
        content: [
          'file+(1)[2].txt',
          overlong,
          'foo\\ ',
        ].join('\n'),
      },
    ]);

    expect(matcher.isIgnored('file+(1)[2].txt')).toBe(true);
    expect(matcher.isIgnored('file12.txt')).toBe(false);
    expect(matcher.isIgnored(overlong)).toBe(false);
    expect(matcher.isIgnored('foo ')).toBe(true);
    expect(matcher.isIgnored('foo')).toBe(false);
  });
});

describe('project-files helpers', () => {
  it('classifies env files, templates, lockfiles, minified bundles, and Docker/Compose names', () => {
    expect(isRealEnvFileName('.env')).toBe(true);
    expect(isRealEnvFileName('.env.local')).toBe(true);
    expect(isRealEnvFileName('.env.production')).toBe(true);
    expect(isRealEnvFileName('staging.env')).toBe(true);

    expect(isRealEnvFileName('.env.example')).toBe(false);
    expect(isRealEnvFileName('.env.sample')).toBe(false);
    expect(isRealEnvFileName('.env.template')).toBe(false);
    expect(isRealEnvFileName('.env.dist')).toBe(false);
    expect(isRealEnvFileName('.env.defaults')).toBe(false);
    expect(isRealEnvFileName('prod.env.example')).toBe(false);

    expect(isLockfile('package-lock.json')).toBe(true);
    expect(isLockfile('apps/web/pnpm-lock.yaml')).toBe(true);
    expect(isLockfile('package.json')).toBe(false);

    expect(isMinifiedOrMapFile('dist/app.min.js')).toBe(true);
    expect(isMinifiedOrMapFile('dist/app.js.map')).toBe(true);
    expect(isMinifiedOrMapFile('src/app.ts')).toBe(false);

    expect(isDockerfileName('Dockerfile')).toBe(true);
    expect(isDockerfileName('Dockerfile.prod')).toBe(true);
    expect(isDockerfileName('api.Dockerfile')).toBe(true);
    expect(isComposeFileName('docker-compose.yml')).toBe(true);
    expect(isComposeFileName('compose.prod.yaml')).toBe(true);
  });

  it('reads bounded files up to maxFiles, handles CRLF lines, and formats capped evidence', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'b.txt': 'line1\r\nline2',
      'a.txt': 'alpha\nbeta',
      'c.txt': 'gamma',
    });

    const ctx: CheckContext = {
      targetPath: root,
      discoveredRoutes: [],
      discovery: {
        ...createEmptyDiscovery(root),
        projectFiles: ['b.txt', 'a.txt', 'c.txt'],
      },
    };

    const readOrder: string[] = [];
    const linesSeen: string[] = [];
    const scan = await forEachBoundedFile(
      ctx,
      ctx.discovery.projectFiles,
      ({ relPath, content }) => {
        readOrder.push(relPath);
        iterateLines(content, (line, lineNumber) => {
          linesSeen.push(`${relPath}:${String(lineNumber)}=${line}`);
        });
      },
      2,
    );

    expect(scan).toEqual({ scannedCount: 2, capHit: true, partial: true });
    expect(readOrder).toEqual(['a.txt', 'b.txt']);
    expect(splitLines('x\r\ny')).toEqual(['x', 'y']);
    expect(linesSeen).toContain('b.txt:1=line1');
    expect(linesSeen).toContain('b.txt:2=line2');

    const manyFindings = Array.from({ length: 12 }, (_, idx) => `item-${String(idx + 1)}`);
    const evidence = formatCappedEvidence(manyFindings, true);
    expect(evidence).toContain('item-10');
    expect(evidence).not.toContain('item-11');
    expect(evidence).toContain('+2 more');
    expect(evidence).toContain('scan was partial');
  });
});
