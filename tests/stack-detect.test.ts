import { afterEach, describe, expect, it } from 'vitest';
import { discoverProject } from '../src/discovery/project.js';
import { detectStacks } from '../src/discovery/stack-detect.js';
import { MAX_PROJECT_FILES } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function stackIdsOf(files: Record<string, string>): Promise<string[]> {
  const dir = await createTempDir();
  await writeFixtureFiles(dir, files);
  const discovery = await discoverProject(dir);
  return discovery.stacks.map((stack) => stack.id);
}

describe('stack detection on sample projects', () => {
  it('recognises a Django project and its version', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'requirements.txt': 'Django==5.0.3\npsycopg2-binary==2.9.9\n',
      'manage.py': 'print("hi")\n',
      Dockerfile: 'FROM python:3.12\n',
    });
    const discovery = await discoverProject(dir);
    expect(discovery.stacks.map((stack) => stack.id)).toEqual(['django', 'docker']);
    expect(discovery.stacks[0]).toMatchObject({
      name: 'Django',
      language: 'Python',
      version: '5.0.3',
      evidenceFile: 'requirements.txt',
    });
    expect(discovery.isNextJs).toBe(false);
    expect(discovery.projectFiles).toContain('manage.py');
  });

  it('recognises Laravel, Express, Flask, Rails, Go Gin and Spring Boot from their manifests', async () => {
    expect(
      await stackIdsOf({ 'composer.json': '{"require":{"laravel/framework":"^11.0"}}' }),
    ).toEqual(['laravel']);
    expect(await stackIdsOf({ 'package.json': '{"dependencies":{"express":"^4.19.2"}}' })).toEqual([
      'express',
    ]);
    expect(await stackIdsOf({ 'requirements.txt': 'flask>=3.0\n' })).toEqual(['flask']);
    expect(
      await stackIdsOf({ Gemfile: "source 'https://rubygems.org'\ngem 'rails', '~> 7.1'\n" }),
    ).toEqual(['rails']);
    expect(
      await stackIdsOf({ 'go.mod': 'module x\n\nrequire github.com/gin-gonic/gin v1.9.1\n' }),
    ).toEqual(['gin']);
    expect(
      await stackIdsOf({
        'pom.xml': '<project><artifactId>spring-boot-starter-web</artifactId></project>',
      }),
    ).toEqual(['spring-boot']);
  });

  it('recognises a Next.js app as both the Next.js discovery and the nextjs stack', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'package.json': '{"dependencies":{"next":"15.1.0","react":"19.0.0"}}',
      'app/page.tsx': 'export default function Page() { return null; }\n',
    });
    const discovery = await discoverProject(dir);
    expect(discovery.isNextJs).toBe(true);
    expect(discovery.stacks.map((stack) => stack.id)).toEqual(['nextjs']);
    expect(discovery.pageRoutes.length).toBeGreaterThan(0);
  });

  it('calls a folder with only an index.html a plain HTML site', async () => {
    expect(await stackIdsOf({ 'index.html': '<html></html>', 'style.css': 'a{}' })).toEqual([
      'static-html',
    ]);
  });

  it('serves the top-level index.html even when a page folder like about/ sorts before it', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'about/index.html': '<html>about</html>',
      'blog/index.html': '<html>blog</html>',
      'index.html': '<html>home</html>',
    });
    const discovery = await discoverProject(dir);
    expect(discovery.stacks[0]).toMatchObject({ id: 'static-html', evidenceFile: 'index.html' });
  });

  it('falls back to a site kept one folder down when there is no top-level index.html', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'site/index.html': '<html></html>', 'README.md': '# hi' });
    const discovery = await discoverProject(dir);
    expect(discovery.stacks[0]).toMatchObject({
      id: 'static-html',
      evidenceFile: 'site/index.html',
    });
  });

  it('keeps a bare language entry only when no framework of that language exists', async () => {
    expect(await stackIdsOf({ 'requirements.txt': 'requests\n' })).toEqual(['python']);
    expect(await stackIdsOf({ 'package.json': '{"name":"x"}' })).toEqual(['node']);
  });

  it('reports nothing for an empty folder and never crashes on a broken manifest', async () => {
    expect(await stackIdsOf({ 'notes.txt': 'hello' })).toEqual([]);
    expect(await stackIdsOf({ 'package.json': '{ not json', 'composer.json': '[]' })).toEqual([
      'php',
    ]);
  });

  it('ignores dependency and build folders when listing files and detecting stacks', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'package.json': '{"dependencies":{"express":"4"}}',
      'node_modules/left-pad/package.json': '{"dependencies":{"next":"1"}}',
      '.git/config': '[core]',
      'src/server.js': 'x',
    });
    const discovery = await discoverProject(dir);
    expect(discovery.projectFiles).toEqual(['package.json', 'src/server.js']);
    expect(discovery.stacks.map((stack) => stack.id)).toEqual(['express']);
  });

  it('caps the file list and says so', async () => {
    const dir = await createTempDir();
    const files: Record<string, string> = {};
    for (let index = 0; index < MAX_PROJECT_FILES + 5; index += 1) {
      files[`files/f${String(index).padStart(5, '0')}.txt`] = '';
    }
    await writeFixtureFiles(dir, files);
    const discovery = await discoverProject(dir);
    expect(discovery.projectFiles).toHaveLength(MAX_PROJECT_FILES);
    expect(discovery.projectFilesTruncated).toBe(true);
    // Writing thousands of files is slow on some Windows disks.
  }, 30_000);
});

describe('detectStacks', () => {
  it('ignores manifests nested deeper than two folders and reads at most a bounded number', async () => {
    const reads: string[] = [];
    const stacks = await detectStacks(['a/b/c/package.json', 'package.json'], async (path) => {
      reads.push(path);
      return '{"dependencies":{"koa":"2"}}';
    });
    expect(reads).toEqual(['package.json']);
    expect(stacks.map((stack) => stack.id)).toEqual(['koa']);
  });

  it('prefers the shallowest manifest as evidence', async () => {
    const stacks = await detectStacks(
      ['api/package.json', 'package.json'],
      async () => '{"dependencies":{"express":"4"}}',
    );
    expect(stacks).toHaveLength(1);
    expect(stacks[0]?.evidenceFile).toBe('package.json');
  });
});
