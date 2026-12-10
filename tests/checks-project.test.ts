import { afterEach, describe, expect, it } from 'vitest';
import { committedEnvFilesCheck } from '../src/checks/project/committed-env-files.js';
import { debugModeOnCheck } from '../src/checks/project/debug-mode-on.js';
import { dependencyHygieneCheck } from '../src/checks/project/dependency-hygiene.js';
import { dockerfileRisksCheck } from '../src/checks/project/dockerfile-risks.js';
import { hardcodedSecretsCheck } from '../src/checks/project/hardcoded-secrets.js';
import { missingGitignoreCheck } from '../src/checks/project/missing-gitignore.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function buildDiscoveredContext(
  files: Record<string, string>,
  overrides: Partial<CheckContext> = {},
): Promise<CheckContext> {
  const root = await createTempDir();
  if (Object.keys(files).length > 0) {
    await writeFixtureFiles(root, files);
  }
  const discovery = await discoverProject(root);
  return {
    targetPath: root,
    discoveredRoutes: [],
    discovery,
    ...overrides,
  };
}

describe('committedEnvFilesCheck (config/committed-env-files)', () => {
  it('passes with "No .env files found" on an empty folder and when only template env files exist', async () => {
    const emptyCtx = await buildDiscoveredContext({});
    const emptyRes = await committedEnvFilesCheck.run(emptyCtx);
    expect(emptyRes.id).toBe('config/committed-env-files');
    expect(emptyRes.passed).toBe(true);
    expect(emptyRes.skipped).not.toBe(true);
    expect(emptyRes.severity).toBe('info');
    expect(emptyRes.summary).toContain('No .env files found');

    const fakeAws = ['AKIA', 'J4Q7W2XB6N9TRM3D'].join('');
    const templateCtx = await buildDiscoveredContext({
      '.env.example': `AWS_ACCESS_KEY_ID=${fakeAws}\nDB_PASSWORD=changeme\n`,
      '.env.sample': 'API_KEY=placeholder\n',
      '.env.template': 'SECRET=your_secret_here\n',
      '.env.dist': 'TOKEN=dummy\n',
      '.env.defaults': 'PORT=3000\n',
    });
    const templateRes = await committedEnvFilesCheck.run(templateCtx);
    expect(templateRes.passed).toBe(true);
    expect(templateRes.skipped).not.toBe(true);
    expect(templateRes.severity).toBe('info');
    expect(templateRes.summary).toContain('No .env files found');
  });

  it('passes when real .env files are ignored by root or nested .gitignore files', async () => {
    const ctx = await buildDiscoveredContext({
      '.gitignore': '.env\n.env.*\n*.env\n!.env.example\n',
      '.env': 'DB_PASSWORD=super_real_password_123\r\n',
      '.env.local': 'PORT=3000\n',
      'staging.env': 'API_KEY=real_api_key_999\n',
      'apps/api/.gitignore': 'local.env\n',
      'apps/api/local.env': 'SECRET=secret_val_456\n',
    });

    const result = await committedEnvFilesCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.skipped).not.toBe(true);
    expect(result.severity).toBe('info');
  });

  it('fails with high severity when an unignored .env file has only non-secret or placeholder values', async () => {
    const ctx = await buildDiscoveredContext({
      '.gitignore': 'node_modules/\n',
      '.env': [
        '# local dev config',
        'PORT=3000',
        'NODE_ENV=development',
        'EMPTY_SECRET=',
        'DB_PASSWORD=changeme',
        'API_KEY=${MY_API_KEY}',
        'PASSWORD_MIN_LENGTH=12',
      ].join('\r\n'),
    });

    const result = await committedEnvFilesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.affectedTarget).toBe('.env');
    expect(result.fixHint).toBeTruthy();
    expect(result.evidence).toContain('.env:1');
  });

  it('fails with critical severity on secret tokens or secret-named keys and never leaks raw secrets', async () => {
    const awsKey = ['AKIA', 'J4Q7W2XB6N9TRM3D'].join('');
    const stripeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_');
    const rawPassword = ['myProd', 'DbPass', '98765'].join('_');

    const ctx = await buildDiscoveredContext({
      '.env.local': [`PORT=3000`, `AWS_ACCESS_KEY_ID=${awsKey}`, `STRIPE_KEY="${stripeKey}"`].join(
        '\r\n',
      ),
      'prod.env': `DB_PASSWORD=${rawPassword}\r\n`,
    });

    const result = await committedEnvFilesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.fixHint).toBeTruthy();
    expect(result.affectedTarget).toContain('.env.local');
    expect(result.affectedTarget).toContain('prod.env');
    expect(result.evidence).toContain('.env.local:2');
    expect(result.evidence).toContain('.env.local:3');
    expect(result.evidence).toContain('prod.env:1');
    expect(result.evidence).toContain('DB_PASSWORD');

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain(stripeKey);
    expect(serialized).not.toContain(rawPassword);
  });

  it('caps findings at 10, notes partial scans, and respects AbortSignal', async () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 12; i += 1) {
      files[`env-${String(i).padStart(2, '0')}.env`] = 'PORT=3000\n';
    }
    const ctx = await buildDiscoveredContext(files);
    const partialCtx: CheckContext = {
      ...ctx,
      discovery: {
        ...ctx.discovery,
        projectFilesTruncated: true,
      },
    };

    const result = await committedEnvFilesCheck.run(partialCtx);
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain('+2 more');
    expect(result.evidence).toContain('scan was partial');

    const controller = new AbortController();
    controller.abort(new Error('cancelled'));
    await expect(
      committedEnvFilesCheck.run({ ...ctx, signal: controller.signal }),
    ).rejects.toThrow();
  });
});

describe('missingGitignoreCheck (config/missing-gitignore)', () => {
  it('skips when no supported project stacks are detected', async () => {
    const emptyCtx = await buildDiscoveredContext({});
    const result = await missingGitignoreCheck.run(emptyCtx);
    expect(result.id).toBe('config/missing-gitignore');
    expect(result.passed).toBe(true);
    expect(result.skipped).toBe(true);
    expect(result.severity).toBe('info');
    expect(result.summary).toMatch(/^Skipped:/);
  });

  it('passes for Node, Python, PHP, Go, and Rails projects with appropriate root .gitignore rules', async () => {
    const nodeCtx = await buildDiscoveredContext({
      'package.json': JSON.stringify({ dependencies: { express: '4.19.0' } }),
      '.gitignore': '.env\r\n.env.*\r\nnode_modules/\r\n',
    });
    expect((await missingGitignoreCheck.run(nodeCtx)).passed).toBe(true);

    const pythonCtx = await buildDiscoveredContext({
      'requirements.txt': 'django==5.0.0\n',
      '.gitignore': '.env*\n.venv/\n',
    });
    expect((await missingGitignoreCheck.run(pythonCtx)).passed).toBe(true);

    const phpCtx = await buildDiscoveredContext({
      'composer.json': JSON.stringify({ require: { 'laravel/framework': '^11.0' } }),
      '.gitignore': '.env\n.env.local\nvendor/\n',
    });
    expect((await missingGitignoreCheck.run(phpCtx)).passed).toBe(true);

    const goCtx = await buildDiscoveredContext({
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      '.gitignore': '.env*\n',
    });
    expect((await missingGitignoreCheck.run(goCtx)).passed).toBe(true);

    const railsCtx = await buildDiscoveredContext({
      Gemfile: 'source "https://rubygems.org"\ngem "rails"\n',
      '.gitignore': '.env*\n',
    });
    expect((await missingGitignoreCheck.run(railsCtx)).passed).toBe(true);
  });

  it('fails with medium severity when no root .gitignore exists for a detected stack', async () => {
    const ctx = await buildDiscoveredContext({
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
    });

    const result = await missingGitignoreCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.skipped).not.toBe(true);
    expect(result.severity).toBe('medium');
    expect(result.affectedTarget).toBe('.gitignore');
    expect(result.fixHint).toBeTruthy();
  });

  it('uses medium severity when .env files exist and .env is not ignored, and low otherwise', async () => {
    const withEnvCtx = await buildDiscoveredContext({
      'package.json': JSON.stringify({ dependencies: { express: '4.19.0' } }),
      '.gitignore': 'node_modules/\n',
      '.env': 'PORT=3000\n',
    });
    const withEnvRes = await missingGitignoreCheck.run(withEnvCtx);
    expect(withEnvRes.passed).toBe(false);
    expect(withEnvRes.severity).toBe('medium');
    expect(withEnvRes.evidence).toContain('.env');
    expect(withEnvRes.evidence).toContain('.env.local');
    expect(withEnvRes.fixHint).toBeTruthy();

    const noEnvCtx = await buildDiscoveredContext({
      'package.json': JSON.stringify({ dependencies: { express: '4.19.0' } }),
      '.gitignore': '.env\n',
    });
    const noEnvRes = await missingGitignoreCheck.run(noEnvCtx);
    expect(noEnvRes.passed).toBe(false);
    expect(noEnvRes.severity).toBe('low');
    expect(noEnvRes.evidence).toContain('.env.local');
    expect(noEnvRes.evidence).toContain('node_modules/');
  });

  it('detects missing venv/.venv for Python and missing vendor/ for PHP, and notes partial scans', async () => {
    const pyCtx = await buildDiscoveredContext({
      'requirements.txt': 'flask==3.0.0\n',
      '.gitignore': '.env*\n',
    });
    const pyRes = await missingGitignoreCheck.run({
      ...pyCtx,
      discovery: { ...pyCtx.discovery, projectFilesTruncated: true },
    });
    expect(pyRes.passed).toBe(false);
    expect(pyRes.severity).toBe('low');
    expect(pyRes.evidence).toContain('venv/ or .venv/');
    expect(pyRes.evidence).toContain('scan was partial');

    const phpCtx = await buildDiscoveredContext({
      'composer.json': JSON.stringify({ require: { 'symfony/framework-bundle': '^7.0' } }),
      '.gitignore': '.env*\n',
    });
    const phpRes = await missingGitignoreCheck.run(phpCtx);
    expect(phpRes.passed).toBe(false);
    expect(phpRes.severity).toBe('low');
    expect(phpRes.evidence).toContain('vendor/');
  });
});

function allText(result: {
  summary: string;
  evidence: string;
  affectedTarget?: string;
  fixHint?: string;
}): string {
  return [result.summary, result.evidence, result.affectedTarget ?? '', result.fixHint ?? ''].join(
    '\n',
  );
}

describe('hardcodedSecretsCheck (config/hardcoded-secrets)', () => {
  const awsKey = ['AKIA', 'J4Q7W2XB6N9TRM3D'].join('');
  const stripeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_');

  it('fails critical on a key in app code and never prints the raw value', async () => {
    const ctx = await buildDiscoveredContext({
      'requirements.txt': 'flask\n',
      'app/db.py': `import os\r\nAWS_KEY = "${awsKey}"\r\nSTRIPE = "${stripeKey}"\r\n`,
    });
    const result = await hardcodedSecretsCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.evidence).toContain('app/db.py:2');
    expect(result.fixHint).toBeTruthy();
    expect(allText(result)).not.toContain(awsKey);
    expect(allText(result)).not.toContain(stripeKey);
  });

  it('passes on clean code, ignores test folders and real env files, and notes what it ignored', async () => {
    const ctx = await buildDiscoveredContext({
      'src/main.go': 'package main\n',
      'tests/fixture.py': `KEY = "${awsKey}"\n`,
      '.env': `AWS=${awsKey}\n`,
      'package-lock.json': `{"x":"${awsKey}"}`,
    });
    const result = await hardcodedSecretsCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.evidence).toContain('1 finding(s) in test/example files were ignored');
  });

  it('flags a private key block and skips when there is nothing to scan', async () => {
    const header = ['-----BEGIN RSA', 'PRIVATE KEY-----'].join(' ');
    const ctx = await buildDiscoveredContext({ 'config/key.json': `{"k":"${header}"}` });
    const result = await hardcodedSecretsCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain('config/key.json:1');

    const empty = await hardcodedSecretsCheck.run(
      await buildDiscoveredContext({ 'notes.txt': 'hi' }),
    );
    expect(empty.skipped).toBe(true);
  });
});

describe('dockerfileRisksCheck (config/dockerfile-risks)', () => {
  it('is skipped without Docker files', async () => {
    const result = await dockerfileRisksCheck.run(
      await buildDiscoveredContext({ 'index.html': '<p>' }),
    );
    expect(result.skipped).toBe(true);
  });

  it('passes a careful Dockerfile', async () => {
    const ctx = await buildDiscoveredContext({
      Dockerfile:
        'FROM node:20.11-alpine AS build\nRUN npm ci\nFROM node:20.11-alpine\nCOPY --from=build /a /a\nUSER node\nCMD ["node","a"]\n',
    });
    const result = await dockerfileRisksCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.skipped).not.toBe(true);
  });

  it('finds root user, latest tag, curl|sh, chmod 777 and a baked-in secret (value hidden)', async () => {
    const password = 'hunter2-real-password';
    const ctx = await buildDiscoveredContext({
      Dockerfile: `FROM python:latest\nENV DB_PASSWORD=${password}\nARG API_TOKEN\nRUN curl -sSL https://x.sh | bash \\\n  && chmod -R 777 /app\nADD https://example.com/a.tar /a\n`,
    });
    const result = await dockerfileRisksCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    for (const part of [
      'runs as root',
      'not pinned',
      'pipes it straight',
      'chmod 777',
      'DB_PASSWORD',
      'ADD downloads',
    ]) {
      expect(result.evidence).toContain(part);
    }
    expect(result.evidence).not.toContain('API_TOKEN');
    expect(allText(result)).not.toContain(password);
  });

  it('flags privileged compose services and public database ports but not loopback ones', async () => {
    const ctx = await buildDiscoveredContext({
      'docker-compose.yml':
        'services:\n  db:\n    image: postgres:16\n    ports:\n      - "5432:5432"\n      - "127.0.0.1:6379:6379"\n  app:\n    privileged: true\n    network_mode: host\n',
    });
    const result = await dockerfileRisksCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('database port 5432');
    expect(result.evidence).not.toContain('6379');
    expect(result.evidence).toContain('privileged');
    expect(result.evidence).toContain('host network');
  });
});

describe('debugModeOnCheck (config/debug-mode-on)', () => {
  it('is skipped when no stack is detected', async () => {
    const result = await debugModeOnCheck.run(await buildDiscoveredContext({ 'notes.txt': 'x' }));
    expect(result.skipped).toBe(true);
  });

  it('flags Django DEBUG = True but not an env-driven or dev-only settings file', async () => {
    const bad = await debugModeOnCheck.run(
      await buildDiscoveredContext({
        'requirements.txt': 'Django==5.0\n',
        'mysite/settings.py': 'SECRET_KEY = "x"\nDEBUG = True\n',
      }),
    );
    expect(bad.passed).toBe(false);
    expect(bad.severity).toBe('high');
    expect(bad.evidence).toContain('mysite/settings.py:2');

    const good = await debugModeOnCheck.run(
      await buildDiscoveredContext({
        'requirements.txt': 'Django==5.0\n',
        'mysite/settings.py': 'import os\nDEBUG = True\nDEBUG = os.environ.get("DEBUG") == "1"\n',
        'mysite/settings_dev.py': 'DEBUG = True\n',
      }),
    );
    expect(good.passed).toBe(true);
  });

  it('flags Flask, Laravel, Rails, Node, Spring and ASP.NET settings', async () => {
    const ctx = await buildDiscoveredContext({
      'package.json': '{"name":"x"}',
      'app.py': 'app.run(host="0.0.0.0", debug=True)\n',
      '.env': 'APP_DEBUG=true\n',
      '.env.local': 'APP_DEBUG=true\n',
      'config/environments/production.rb': 'config.consider_all_requests_local = true\n',
      Dockerfile: 'ENV NODE_ENV development\nENV ASPNETCORE_ENVIRONMENT=Development\n',
      'src/main/resources/application.properties': 'management.endpoints.web.exposure.include=*\n',
    });
    const result = await debugModeOnCheck.run(ctx);
    expect(result.passed).toBe(false);
    for (const part of [
      'app.py:1',
      '.env:1',
      'production.rb:1',
      'Dockerfile:1',
      'Dockerfile:2',
      'application.properties:1',
    ]) {
      expect(result.evidence).toContain(part);
    }
    expect(result.evidence).not.toContain('.env.local');
  });

  it('sees Flask debug=True after an argument that has brackets in it, and not debug=False', async () => {
    const bad = await debugModeOnCheck.run(
      await buildDiscoveredContext({
        'requirements.txt': 'flask==3.0\n',
        'app.py': 'app.run(host="0.0.0.0", port=int(os.environ.get("PORT", 5000)), debug=True)\n',
      }),
    );
    expect(bad.passed).toBe(false);
    const good = await debugModeOnCheck.run(
      await buildDiscoveredContext({
        'requirements.txt': 'flask==3.0\n',
        'app.py': 'app.run(port=int(os.environ.get("PORT", 5000)), debug=False)\nprint(run(a), debug=True)\n',
      }),
    );
    expect(good.passed).toBe(true);
  });
});

describe('dependencyHygieneCheck (config/dependency-hygiene)', () => {
  it('is skipped without a manifest', async () => {
    const result = await dependencyHygieneCheck.run(
      await buildDiscoveredContext({ 'index.html': '<p>' }),
    );
    expect(result.skipped).toBe(true);
  });

  it('passes when lockfiles exist and versions are bounded', async () => {
    const ctx = await buildDiscoveredContext({
      'package.json': '{"dependencies":{"express":"^4.19.2"}}',
      'package-lock.json': '{}',
      'composer.json': '{"require":{"php":"^8.2","laravel/framework":"^11"}}',
      'composer.lock': '{}',
      'requirements.txt': 'a==1\nb==2\n',
    });
    const result = await dependencyHygieneCheck.run(ctx);
    expect(result.passed).toBe(true);
    expect(result.skipped).not.toBe(true);
  });

  it('flags a missing lockfile (medium) and open versions (low)', async () => {
    const ctx = await buildDiscoveredContext({
      'package.json': '{"dependencies":{"a":"*","b":"latest","c":"git+https://x/y.git","d":"^1"}}',
      Gemfile: "gem 'rails'\n",
    });
    const result = await dependencyHygieneCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('medium');
    expect(result.evidence).toContain('no lockfile');
    expect(result.evidence).toContain('dependency "a"');
    expect(result.evidence).toContain('Gemfile.lock');
    expect(result.evidence).not.toContain('"d"');
  });

  it('accepts a monorepo lockfile at the root and flags many unpinned requirements', async () => {
    const mono = await dependencyHygieneCheck.run(
      await buildDiscoveredContext({
        'package.json': '{"workspaces":["apps/*"]}',
        'pnpm-lock.yaml': 'lockfileVersion: 9',
        'apps/web/package.json': '{"dependencies":{"react":"^19"}}',
      }),
    );
    expect(mono.passed).toBe(true);

    const py = await dependencyHygieneCheck.run(
      await buildDiscoveredContext({ 'requirements.txt': 'a\nb\nc\nd\ne==1\n-r other.txt\n# c\n' }),
    );
    expect(py.passed).toBe(false);
    expect(py.severity).toBe('low');
    expect(py.evidence).toContain('4 requirement(s)');
  });
});
