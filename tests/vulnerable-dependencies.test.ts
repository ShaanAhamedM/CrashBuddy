import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePackageLock, parseRequirements } from '../src/checks/project/dependency-versions.js';
import { makeVulnerableDependenciesCheck } from '../src/checks/project/vulnerable-dependencies.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const servers: Server[] = [];

afterEach(async () => {
  await cleanupTempDirs();
  for (const server of servers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
});

interface FakeOsv {
  readonly url: string;
  readonly queries: unknown[];
}

/** A stand-in for osv.dev that knows two vulnerable versions. */
async function startFakeOsv(options: { failWith?: number } = {}): Promise<FakeOsv> {
  const queries: unknown[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      if (options.failWith !== undefined) {
        res.statusCode = options.failWith;
        res.end('{}');
        return;
      }
      res.setHeader('content-type', 'application/json');
      if (req.url === '/v1/querybatch') {
        const parsed = JSON.parse(body) as {
          queries: { package: { name: string }; version: string }[];
        };
        queries.push(...parsed.queries);
        const results = parsed.queries.map((query) => {
          if (query.package.name === 'lodash' && query.version === '4.17.15') {
            return { vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] };
          }
          if (query.package.name === 'django' && query.version === '2.2.0') {
            return { vulns: [{ id: 'PYSEC-2020-1' }, { id: 'GHSA-dddd-eeee-ffff' }] };
          }
          return {};
        });
        res.end(JSON.stringify({ results }));
      } else if (req.url === '/v1/vulns/GHSA-aaaa-bbbb-cccc') {
        res.end(
          JSON.stringify({
            summary: 'Prototype pollution in lodash',
            database_specific: { severity: 'HIGH' },
          }),
        );
      } else if (req.url === '/v1/vulns/PYSEC-2020-1') {
        res.end(JSON.stringify({ summary: 'Minor issue', database_specific: { severity: 'LOW' } }));
      } else {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}`, queries };
}

const LOCK_V3 = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'app', version: '1.0.0' },
    'node_modules/lodash': { version: '4.17.15' },
    'node_modules/left-pad': { version: '1.3.0' },
    'node_modules/a/node_modules/b': { version: '2.0.0' },
    'node_modules/linked': { link: true, resolved: '../x' },
  },
});

async function contextOf(dir: string, online: boolean): Promise<CheckContext> {
  return {
    targetPath: dir,
    discoveredRoutes: [],
    discovery: await discoverProject(dir),
    ...(online ? { allowOnlineLookups: true } : {}),
  };
}

describe('lockfile parsers', () => {
  it('reads package-lock v3, including nested packages, and skips links and the root', () => {
    const found = parsePackageLock(LOCK_V3, 'package-lock.json');
    expect(found.map((item) => `${item.name}@${item.version}`).sort()).toEqual([
      'b@2.0.0',
      'left-pad@1.3.0',
      'lodash@4.17.15',
    ]);
  });

  it('reads package-lock v1 nested dependencies', () => {
    const v1 = JSON.stringify({
      lockfileVersion: 1,
      dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.1.0' } } } },
    });
    expect(parsePackageLock(v1, 'x').map((item) => item.name)).toEqual(['a', 'b']);
  });

  it('gives nothing for invalid JSON or git/file versions', () => {
    expect(parsePackageLock('{not json', 'x')).toEqual([]);
    const odd = JSON.stringify({ packages: { 'node_modules/x': { version: 'git+ssh://x' } } });
    expect(parsePackageLock(odd, 'x')).toEqual([]);
  });

  it('reads only pinned lines from requirements.txt', () => {
    const text = [
      '# comment',
      'Django==2.2.0',
      'requests[security]==2.31.0 ; python_version > "3"',
      'flask>=2.0',
      'numpy',
      '-r other.txt',
      'six==1.16.0  # trailing',
    ].join('\n');
    expect(
      parseRequirements(text, 'requirements.txt').map((item) => `${item.name}@${item.version}`),
    ).toEqual(['django@2.2.0', 'requests@2.31.0', 'six@1.16.0']);
  });
});

describe('config/vulnerable-dependencies', () => {
  it('does not apply, and skips when asked for, unless --online was given', async () => {
    const dir = await createTempDir();
    await writeFile(join(dir, 'package-lock.json'), LOCK_V3, 'utf8');
    const check = makeVulnerableDependenciesCheck({ baseUrl: 'http://127.0.0.1:1' });
    const ctx = await contextOf(dir, false);
    expect(check.appliesTo?.(ctx)).toBe(false);
    const result = await check.run(ctx);
    expect(result.skipped).toBe(true);
    expect(result.summary).toContain('--online');
  });

  it('reports known-vulnerable versions with their severity and sends only names and versions', async () => {
    const dir = await createTempDir();
    await writeFile(join(dir, 'package-lock.json'), LOCK_V3, 'utf8');
    await writeFile(join(dir, 'requirements.txt'), 'django==2.2.0\nrequests==2.31.0\n', 'utf8');
    const osv = await startFakeOsv();
    const check = makeVulnerableDependenciesCheck({ baseUrl: osv.url });
    const ctx = await contextOf(dir, true);
    expect(check.appliesTo?.(ctx)).toBe(true);

    const result = await check.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.summary).toContain('2 dependency');
    expect(result.evidence).toContain('lodash@4.17.15');
    expect(result.evidence).toContain('GHSA-aaaa-bbbb-cccc');
    expect(result.evidence).toContain('Prototype pollution in lodash');
    expect(result.evidence).toContain('django@2.2.0');
    expect(result.locations?.map((place) => place.file).sort()).toEqual([
      'package-lock.json',
      'requirements.txt',
    ]);
    // Nothing about the project but package names and versions leaves the machine.
    for (const query of osv.queries) {
      expect(Object.keys(query as object).sort()).toEqual(['package', 'version']);
    }
    expect(osv.queries).toHaveLength(5);
  });

  it('passes when nothing known is wrong', async () => {
    const dir = await createTempDir();
    await writeFile(
      join(dir, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/left-pad': { version: '1.3.0' } } }),
      'utf8',
    );
    const osv = await startFakeOsv();
    const result = await makeVulnerableDependenciesCheck({ baseUrl: osv.url }).run(
      await contextOf(dir, true),
    );
    expect(result.passed).toBe(true);
    expect(result.evidence).toContain('Checked 1 package');
  });

  it('skips with a reason, and never fails the run, when the database cannot be reached', async () => {
    const dir = await createTempDir();
    await writeFile(join(dir, 'package-lock.json'), LOCK_V3, 'utf8');
    const down = await startFakeOsv({ failWith: 503 });
    const refused = await makeVulnerableDependenciesCheck({ baseUrl: down.url }).run(
      await contextOf(dir, true),
    );
    expect(refused.skipped).toBe(true);
    expect(refused.summary).toContain('503');

    const unreachable = await makeVulnerableDependenciesCheck({
      baseUrl: 'http://127.0.0.1:1',
    }).run(await contextOf(dir, true));
    expect(unreachable.skipped).toBe(true);
    expect(unreachable.summary).toContain('could not be reached');
  });

  it('skips when there is no lockfile with exact versions', async () => {
    const dir = await createTempDir();
    await writeFile(join(dir, 'requirements.txt'), 'flask>=2.0\n', 'utf8');
    const result = await makeVulnerableDependenciesCheck({ baseUrl: 'http://127.0.0.1:1' }).run(
      await contextOf(dir, true),
    );
    expect(result.skipped).toBe(true);
    expect(result.summary).toContain('no exact package versions');
  });
});
