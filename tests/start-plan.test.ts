import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from '../src/core/project-config.js';
import { discoverProject } from '../src/discovery/project.js';
import { planStart, type StartPlan } from '../src/harness/start-plan.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

interface PlanOptions {
  readonly config?: ProjectConfig;
  readonly platform?: NodeJS.Platform;
  readonly folders?: readonly string[];
  readonly npmCliPath?: string;
}

async function plan(files: Record<string, string>, options: PlanOptions = {}) {
  const rootDir = await createTempDir();
  await writeFixtureFiles(rootDir, files);
  for (const folder of options.folders ?? []) {
    await mkdir(join(rootDir, folder), { recursive: true });
  }
  const discovery = await discoverProject(rootDir);
  const known = new Set([...Object.keys(files), ...(options.folders ?? [])]);
  return planStart({
    rootDir,
    discovery,
    config: options.config ?? {},
    port: 4321,
    platform: options.platform ?? 'linux',
    exists: async (relativePath) => known.has(relativePath),
    readText: async (relativePath) => files[relativePath],
    ...(options.npmCliPath !== undefined ? { npmCliPath: options.npmCliPath } : {}),
  });
}

function expectPlan(result: Awaited<ReturnType<typeof plan>>): StartPlan {
  if (!result.ok) {
    throw new Error(`expected a plan but got: ${result.reason}`);
  }
  return result.plan;
}

describe('planStart', () => {
  it('uses the start command from crashbuddy.json and fills in {port}', async () => {
    const result = expectPlan(
      await plan(
        { 'package.json': '{"name":"x"}' },
        {
          config: { start: 'node server.js --port {port} --name "two words"', env: { MODE: 'x' } },
        },
      ),
    );
    expect(result.source).toBe('config');
    expect(result.command).toBe('node');
    expect(result.args).toEqual(['server.js', '--port', '4321', '--name', 'two words']);
    expect(result.env).toMatchObject({ PORT: '4321', MODE: 'x' });
    expect(result.label).not.toContain('two words');
  });

  it('explains a bad start command instead of running it', async () => {
    const result = await plan(
      { 'index.html': 'x' },
      { config: { start: 'npm run a && npm run b' } },
    );
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('shell feature');
  });

  it('starts Express with its start script and the PORT variable', async () => {
    const result = expectPlan(
      await plan(
        { 'package.json': '{"dependencies":{"express":"4"},"scripts":{"start":"node a.js"}}' },
        { folders: ['node_modules'] },
      ),
    );
    expect(result.command).toBe('npm');
    expect(result.args).toEqual(['run', 'start']);
    expect(result.env['PORT']).toBe('4321');
  });

  it('passes --port to Vite, prefers start over dev, and falls back to dev', async () => {
    const vite = expectPlan(
      await plan(
        { 'package.json': '{"devDependencies":{"vite":"5"},"scripts":{"dev":"vite"}}' },
        { folders: ['node_modules'] },
      ),
    );
    expect(vite.args).toEqual([
      'run',
      'dev',
      '--',
      '--port',
      '4321',
      '--host',
      '127.0.0.1',
      '--strictPort',
    ]);
  });

  it('tests a Vite, Astro, SvelteKit or Nuxt site the way it is deployed: build, then preview', async () => {
    const scripts = '"scripts":{"dev":"vite","build":"vite build","preview":"vite preview"}';
    const vite = expectPlan(
      await plan(
        { 'package.json': `{"devDependencies":{"vite":"5"},${scripts}}` },
        { folders: ['node_modules'] },
      ),
    );
    expect(vite.label).toContain('build, then preview');
    expect(vite.prepare?.args).toEqual(['run', 'build']);
    expect(vite.args.slice(0, 3)).toEqual(['run', 'preview', '--']);
    expect(vite.args).toContain('--strictPort');
    expect(vite.fallback?.args.slice(0, 2)).toEqual(['run', 'dev']);
  });

  it('keeps the dev server when there is no build or no preview script, or a start script exists', async () => {
    const noPreview = expectPlan(
      await plan(
        {
          'package.json':
            '{"devDependencies":{"vite":"5"},"scripts":{"dev":"vite","build":"vite build"}}',
        },
        { folders: ['node_modules'] },
      ),
    );
    expect(noPreview.prepare).toBeUndefined();
    const hasStart = expectPlan(
      await plan(
        {
          'package.json':
            '{"devDependencies":{"vite":"5"},"scripts":{"start":"vite","dev":"vite","build":"b","preview":"p"}}',
        },
        { folders: ['node_modules'] },
      ),
    );
    expect(hasStart.prepare).toBeUndefined();
    expect(hasStart.args.slice(0, 2)).toEqual(['run', 'start']);
  });

  it('asks for npm install when node_modules is missing and for a script when there is none', async () => {
    const noModules = await plan({
      'package.json': '{"dependencies":{"express":"4"},"scripts":{"start":"node a.js"}}',
    });
    expect(JSON.stringify(noModules)).toContain('npm install');
    const noScript = await plan(
      { 'package.json': '{"dependencies":{"express":"4"}}' },
      { folders: ['node_modules'] },
    );
    expect(noScript).toMatchObject({ ok: false });
    expect(noScript.ok ? '' : noScript.reason).toContain('no "start", "dev" or "serve" script');
  });

  it('runs npm through node on Windows and refuses when npm cannot be found', async () => {
    const files = {
      'package.json': '{"dependencies":{"express":"4"},"scripts":{"start":"node a.js"}}',
    };
    const found = expectPlan(
      await plan(files, {
        platform: 'win32',
        folders: ['node_modules'],
        npmCliPath: 'C:/n/npm-cli.js',
      }),
    );
    expect(found.command).toBe(process.execPath);
    expect(found.args).toEqual(['C:/n/npm-cli.js', 'run', 'start']);
    const missing = await plan(files, { platform: 'win32', folders: ['node_modules'] });
    expect(JSON.stringify(missing)).toContain('Could not find npm');
  });

  it('starts Django with runserver on the chosen port, using a virtual environment when present', async () => {
    const result = expectPlan(
      await plan({
        'requirements.txt': 'Django==5.0\n',
        'manage.py': 'x',
        'myenv/ignored': 'x',
      }),
    );
    expect(result.command).toBe('python3');
    expect(result.args).toEqual(['manage.py', 'runserver', '127.0.0.1:4321', '--noreload']);

    const venv = expectPlan(
      await plan({ 'requirements.txt': 'Django==5.0\n', 'manage.py': 'x', '.venv/bin/python': '' }),
    );
    expect(venv.command).toContain('.venv');
  });

  it('starts Flask and FastAPI, and explains when it cannot find the app', async () => {
    const flask = expectPlan(await plan({ 'requirements.txt': 'flask\n', 'app.py': 'x' }));
    expect(flask.args).toEqual(['-m', 'flask', 'run', '--host', '127.0.0.1', '--port', '4321']);

    const fastapi = expectPlan(
      await plan({ 'requirements.txt': 'fastapi\n', 'app/main.py': 'app = FastAPI()\n' }),
    );
    expect(fastapi.args.slice(0, 3)).toEqual(['-m', 'uvicorn', 'app.main:app']);

    // A folder such as api/, an app variable with another name, and arguments over several lines.
    const nested = expectPlan(
      await plan({
        'requirements.txt': 'fastapi\n',
        'api/main.py': 'from fastapi import FastAPI\n\napi = FastAPI(\n    title="Demo",\n)\n',
      }),
    );
    expect(nested.args.slice(0, 3)).toEqual(['-m', 'uvicorn', 'api.main:api']);

    // A mention in a comment or a string is not an app.
    const mention = await plan({
      'requirements.txt': 'fastapi\n',
      'main.py': '# app = FastAPI() lives elsewhere\nprint("FastAPI()")\n',
    });
    expect(JSON.stringify(mention)).toContain('FastAPI()');

    expect(JSON.stringify(await plan({ 'requirements.txt': 'flask\n' }))).toContain('no app.py');
    expect(JSON.stringify(await plan({ 'requirements.txt': 'fastapi\n' }))).toContain('FastAPI()');
  });

  it('starts Laravel with artisan serve and asks for composer install first', async () => {
    const files = {
      'composer.json': '{"require":{"laravel/framework":"^11"}}',
      artisan: '#!/usr/bin/env php',
    };
    const laravel = expectPlan(await plan(files, { folders: ['vendor'] }));
    expect(laravel.command).toBe('php');
    expect(laravel.args).toEqual(['artisan', 'serve', '--host=127.0.0.1', '--port=4321']);
    expect(JSON.stringify(await plan(files))).toContain('composer install');
  });

  it('starts Rails, Go, ASP.NET and Spring Boot, and refuses what it cannot', async () => {
    const rails = expectPlan(await plan({ Gemfile: "gem 'rails'\n", 'bin/rails': 'x' }));
    expect(rails.command).toBe('ruby');
    expect(expectPlan(await plan({ 'go.mod': 'module x\n' })).args).toEqual(['run', '.']);
    expect(
      expectPlan(await plan({ 'a.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>' }))
        .args,
    ).toContain('http://127.0.0.1:4321');
    const spring = expectPlan(await plan({ 'pom.xml': '<a>spring-boot</a>', mvnw: 'x' }));
    expect(spring.command).toBe('./mvnw');
    expect(
      JSON.stringify(
        await plan({ 'pom.xml': '<a>spring-boot</a>', mvnw: 'x' }, { platform: 'win32' }),
      ),
    ).toContain('Windows');
    expect(
      JSON.stringify(await plan({ 'composer.json': '{"require":{}}', 'wp-config.php': 'x' })),
    ).toContain('database');
  });

  it('serves a plain HTML site with the built-in file server', async () => {
    const result = expectPlan(await plan({ 'index.html': '<p>hi</p>' }));
    expect(result).toMatchObject({ kind: 'static', source: 'static', port: 4321, cwdRel: '' });
  });

  it('says what to do when the project type is unknown', async () => {
    const result = await plan({ 'notes.txt': 'x' });
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('crashbuddy.json');
  });
});
