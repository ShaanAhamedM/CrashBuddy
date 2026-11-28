import { createServer, type RequestListener, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { idorCrossAccountCheck } from '../src/checks/auth/idor-cross-account.js';
import { privateCacheHeadersCheck } from '../src/checks/auth/private-cache-headers.js';
import {
  compareOwnedResourceLeak,
  extractAutoDiscoveredIds,
  isMeaningfulOwnedResource,
} from '../src/checks/auth/resource-matcher.js';
import { registerDefaultChecks } from '../src/checks/index.js';
import {
  loadAndMergeAuthConfig,
  loadAuthConfigFile,
  normalizeOwnedRoutePath,
  parseHeaderFlagValue,
  redactHeaderSummary,
  redactRouteForDisplay,
} from '../src/core/auth-config.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const activeMockServers: Server[] = [];

async function startMockServer(
  handler: RequestListener,
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer(handler);
  activeMockServers.push(server);
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        rejectPort(new Error('Expected TCP server address'));
        return;
      }
      resolvePort(addr.port);
    });
  });

  return { server, url: `http://127.0.0.1:${String(port)}` };
}

function makeApiDiscovery(apiRoutes: readonly { readonly path: string; readonly methods: readonly ('GET' | 'POST')[] }[]): DiscoveredProject {
  const base = createEmptyDiscovery('/tmp/mock-auth-app');
  return {
    ...base,
    isNextJs: true,
    apiRoutes: apiRoutes.map((entry) => ({
      urlPath: entry.path,
      filePath: `src/app${entry.path}/route.ts`,
      router: 'app',
      methods: entry.methods,
    })),
  };
}

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const found = results.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`Missing CheckResult for "${id}".`);
  }
  return found;
}

afterEach(async () => {
  await cleanupTempDirs();
  while (activeMockServers.length > 0) {
    const server = activeMockServers.pop();
    if (server !== undefined) {
      await new Promise<void>((resolveClose) => {
        server.close(() => {
          resolveClose();
        });
      });
    }
  }
});

describe('Step 5 auth config loading, validation, and redaction', () => {
  it('loads valid --auth-config JSON and merges CLI flags case-insensitively', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'auth.json': JSON.stringify({
        userA: {
          label: 'Account A',
          headers: {
            'x-user-id': 'old-a',
            Authorization: 'Bearer file-token-A',
          },
          ownedRoutes: ['/api/orders/order-1'],
        },
        userB: {
          headers: {
            'x-user-id': 'user-b-file',
          },
        },
      }),
    });

    const configPath = join(dir, 'auth.json');
    const merged = await loadAndMergeAuthConfig({
      authConfigPath: configPath,
      userAHeaders: ['X-User-Id: user-a-override', 'Cookie: sid=cli-cookie-a'],
      userBHeaders: ['Authorization: Bearer cli-token-B'],
      ownedRoutes: ['api/invoices/inv-99/', '/api/orders/order-1'],
    });

    expect(merged?.userA?.label).toBe('Account A');
    expect(merged?.userA?.headers).toEqual({
      'X-User-Id': 'user-a-override',
      Authorization: 'Bearer file-token-A',
      Cookie: 'sid=cli-cookie-a',
    });
    expect(merged?.userA?.ownedRoutes).toEqual(['/api/orders/order-1', '/api/invoices/inv-99']);
    expect(merged?.userB?.headers).toEqual({
      'x-user-id': 'user-b-file',
      Authorization: 'Bearer cli-token-B',
    });

    const summary = redactHeaderSummary(merged?.userA?.headers ?? {});
    expect(summary).toContain('X-User-Id');
    expect(summary).toContain('Authorization');
    expect(summary).toContain('Cookie');
    expect(summary).not.toContain('user-a-override');
    expect(summary).not.toContain('file-token-A');
    expect(summary).not.toContain('cli-cookie-a');
    expect(redactHeaderSummary({})).toBe('[none]');
  });

  it('rejects malformed configs, invalid header flags, and missing files without ever leaking credential strings', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'broken.json': '{"userA": {"headers": {"Authorization": "Bearer super_secret_parse_leak_999" ',
      'unknown-key.json': JSON.stringify({ userA: { headers: { Authorization: 'Bearer tok' } }, admin: {} }),
    });

    await expect(loadAuthConfigFile(join(dir, 'does-not-exist.json'))).rejects.toThrow(
      /Unable to read auth config file/,
    );

    let parseErr: unknown;
    try {
      await loadAuthConfigFile(join(dir, 'broken.json'));
    } catch (err: unknown) {
      parseErr = err;
    }
    expect(parseErr).toBeInstanceOf(Error);
    expect((parseErr as Error).message).toContain('invalid JSON syntax');
    expect((parseErr as Error).message).not.toContain('super_secret_parse_leak_999');

    await expect(loadAuthConfigFile(join(dir, 'unknown-key.json'))).rejects.toThrow(
      /Unknown top-level key/,
    );

    let badFlagErr: unknown;
    try {
      parseHeaderFlagValue('MissingColonSecret999');
    } catch (err: unknown) {
      badFlagErr = err;
    }
    expect(badFlagErr).toBeInstanceOf(Error);
    expect((badFlagErr as Error).message).not.toContain('MissingColonSecret999');

    expect(() => parseHeaderFlagValue('Authorization: bad\r\ninjection')).toThrow(/CR, LF, and NUL/);
    expect(() => normalizeOwnedRoutePath('/api/orders/*')).toThrow(/wildcards/);

    await expect(
      loadAndMergeAuthConfig({ ownedRoutes: ['/api/orders/1'] }),
    ).rejects.toThrow(/--owned-route requires primary userA auth headers/);
  });

  it('extracts up to 3 generic IDs and detects structural leaks without echoing raw payload values', () => {
    const listJson = JSON.stringify({
      data: [{ id: 'inv-1' }, { id: 'inv-2' }, { id: 'inv-3' }, { id: 'inv-4' }],
    });
    expect(extractAutoDiscoveredIds(listJson, 'id', 3)).toEqual(['inv-1', 'inv-2', 'inv-3']);

    expect(isMeaningfulOwnedResource(200, JSON.stringify({ data: [] }))).toBe(false);
    expect(isMeaningfulOwnedResource(200, JSON.stringify({ error: 'nope' }))).toBe(false);
    expect(isMeaningfulOwnedResource(200, JSON.stringify({ id: 'inv-1', ssn: 'confidential-ssn-1234' }))).toBe(true);

    const leak = compareOwnedResourceLeak(
      JSON.stringify({ requestedBy: 'user-a', invoice: { id: 'inv-1', ssn: 'confidential-ssn-1234', total: 500 } }),
      JSON.stringify({ requestedBy: 'user-b', invoice: { id: 'inv-1', ssn: 'confidential-ssn-1234', total: 500 } }),
    );
    expect(leak.leaked).toBe(true);
    if (leak.leaked) {
      expect(leak.structuralProof).toContain('invoice');
      expect(leak.structuralProof).not.toContain('confidential-ssn-1234');
      expect(leak.structuralProof).not.toContain('inv-1');
    }
  });
});

describe('Step 5 skipping behavior', () => {
  it('skips both auth checks when localUrl or auth config is absent, and allows single-account cache check', async () => {
    const noUrlCtx: CheckContext = {
      targetPath: '/tmp/no-url',
      auth: {
        userA: { headers: { Authorization: 'Bearer A' }, ownedRoutes: ['/api/orders/1'] },
        userB: { headers: { Authorization: 'Bearer B' } },
      },
      discoveredRoutes: ['/api/orders/[id]'],
      discovery: makeApiDiscovery([]),
    };

    const idorNoUrl = await idorCrossAccountCheck.run(noUrlCtx);
    const cacheNoUrl = await privateCacheHeadersCheck.run(noUrlCtx);
    expect(idorNoUrl.skipped).toBe(true);
    expect(cacheNoUrl.skipped).toBe(true);

    const noAuthCtx: CheckContext = {
      targetPath: '/tmp/no-auth',
      localUrl: 'http://127.0.0.1:3000',
      discoveredRoutes: ['/api/me'],
      discovery: makeApiDiscovery([{ path: '/api/me', methods: ['GET'] }]),
    };

    const idorNoAuth = await idorCrossAccountCheck.run(noAuthCtx);
    const cacheNoAuth = await privateCacheHeadersCheck.run(noAuthCtx);
    expect(idorNoAuth.skipped).toBe(true);
    expect(cacheNoAuth.skipped).toBe(true);

    const { url } = await startMockServer((req, res) => {
      if (req.url === '/api/me' && req.headers.authorization === 'Bearer secret-only-A') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
        });
        res.end('{"user":"A"}');
        return;
      }
      res.writeHead(401);
      res.end('Unauthorized');
    });

    const singleUserCtx: CheckContext = {
      targetPath: '/tmp/single-auth',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer secret-only-A' } },
      },
      discoveredRoutes: ['/api/me'],
      discovery: makeApiDiscovery([{ path: '/api/me', methods: ['GET'] }]),
    };

    const idorSingle = await idorCrossAccountCheck.run(singleUserCtx);
    const cacheSingle = await privateCacheHeadersCheck.run(singleUserCtx);
    expect(idorSingle.skipped).toBe(true);
    expect(cacheSingle.skipped).not.toBe(true);
    expect(cacheSingle.passed).toBe(true);
  });
});

describe('Step 5 mock HTTP server IDOR and Cache-Control checks', () => {
  it('auto-discovers dynamic child IDs from list endpoints, catches critical IDORs, and passes safe isolation', async () => {
    const { url } = await startMockServer((req, res) => {
      const authHeader = req.headers.authorization;
      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

      if (authHeader === undefined) {
        if (pathname === '/api/invoices/inv-2') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"inv-2","ssn":"confidential-ssn-1234","amount":99}');
          return;
        }
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      if (pathname === '/api/invoices' && authHeader === 'Bearer secret-A-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[{"id":"inv-1"},{"id":"inv-2"}]}');
        return;
      }

      // Buggy route: inv-1 is leaked to userB, inv-2 is leaked unauthenticated!
      if (pathname === '/api/invoices/inv-1' && (authHeader === 'Bearer secret-A-token' || authHeader === 'Bearer secret-B-token')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"inv-1","ssn":"confidential-ssn-1234","owner":"acct-a"}');
        return;
      }
      if (pathname === '/api/invoices/inv-2' && authHeader === 'Bearer secret-A-token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"inv-2","ssn":"confidential-ssn-1234","amount":99}');
        return;
      }

      // Safe routes: /api/safe/safe-1 checks ownership, /api/me returns distinct profiles, /api/list returns empty [] for B
      if (pathname === '/api/safe/safe-1') {
        if (authHeader === 'Bearer secret-A-token') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"safe-1","secret":"only-a"}');
          return;
        }
        res.writeHead(403);
        res.end('{"error":"forbidden"}');
        return;
      }
      if (pathname === '/api/me') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(authHeader === 'Bearer secret-A-token' ? '{"id":"uA","email":"a@x.com"}' : '{"id":"uB","email":"b@x.com"}');
        return;
      }
      if (pathname === '/api/user-list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(authHeader === 'Bearer secret-A-token' ? '{"data":[{"id":"uA-item"}]}' : '{"data":[]}');
        return;
      }

      res.writeHead(404);
      res.end('{"error":"not found"}');
    });

    const leakyCtx: CheckContext = {
      targetPath: '/tmp/idor-mock',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer secret-A-token' } },
        userB: { headers: { Authorization: 'Bearer secret-B-token' } },
      },
      discoveredRoutes: ['/api/invoices', '/api/invoices/[id]'],
      discovery: makeApiDiscovery([
        { path: '/api/invoices', methods: ['GET'] },
        { path: '/api/invoices/[id]', methods: ['GET'] },
      ]),
    };

    const leakyRes = await idorCrossAccountCheck.run(leakyCtx);
    expect(leakyRes.passed).toBe(false);
    expect(leakyRes.severity).toBe('critical');
    expect(leakyRes.evidence).toContain('/api/invoices/inv-1');
    expect(leakyRes.evidence).toContain('/api/invoices/inv-2');

    const serializedLeak = JSON.stringify(leakyRes);
    expect(serializedLeak).not.toContain('secret-A-token');
    expect(serializedLeak).not.toContain('secret-B-token');
    expect(serializedLeak).not.toContain('confidential-ssn-1234');

    const safeCtx: CheckContext = {
      targetPath: '/tmp/idor-safe-mock',
      localUrl: url,
      auth: {
        userA: {
          headers: { Authorization: 'Bearer secret-A-token' },
          ownedRoutes: ['/api/safe/safe-1', '/api/me', '/api/user-list'],
        },
        userB: { headers: { Authorization: 'Bearer secret-B-token' } },
      },
      discoveredRoutes: ['/api/safe/[id]', '/api/me', '/api/user-list'],
      discovery: makeApiDiscovery([]),
    };

    const safeRes = await idorCrossAccountCheck.run(safeCtx);
    expect(safeRes.passed).toBe(true);
    expect(safeRes.skipped).not.toBe(true);
    expect(safeRes.severity).toBe('info');
  });

  it('enforces high/medium Cache-Control and Vary checks on authenticated GET endpoints', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.headers.authorization !== 'Bearer cache-token-A') {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }

      const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
      if (pathname === '/api/public-leak') {
        res.writeHead(200, { 'cache-control': 'public, max-age=300', 'content-type': 'application/json' });
        res.end('{"secret":"public"}');
        return;
      }
      if (pathname === '/api/s-maxage-leak') {
        res.writeHead(200, { 'cache-control': 's-maxage=60', 'content-type': 'application/json' });
        res.end('{"secret":"cdn"}');
        return;
      }
      if (pathname === '/api/missing-cache-control') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"secret":"default"}');
        return;
      }
      if (pathname === '/api/missing-vary') {
        res.writeHead(200, { 'cache-control': 'private, max-age=60', 'content-type': 'application/json' });
        res.end('{"secret":"vary"}');
        return;
      }
      if (pathname === '/api/safe-next-dynamic') {
        res.writeHead(200, {
          'cache-control': 'private, no-cache, no-store, max-age=0, must-revalidate',
          'content-type': 'application/json',
        });
        res.end('{"ok":true}');
        return;
      }
      if (pathname === '/api/safe-private-vary') {
        res.writeHead(200, {
          'cache-control': 'private, max-age=60',
          vary: 'Authorization, Accept-Encoding',
          'content-type': 'application/json',
        });
        res.end('{"ok":true}');
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    const makeCacheCtx = (paths: readonly string[]): CheckContext => ({
      targetPath: '/tmp/cache-mock',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer cache-token-A' } },
      },
      discoveredRoutes: paths,
      discovery: makeApiDiscovery(paths.map((path) => ({ path, methods: ['GET'] }))),
    });

    const highRes = await privateCacheHeadersCheck.run(makeCacheCtx(['/api/public-leak', '/api/s-maxage-leak']));
    expect(highRes.passed).toBe(false);
    expect(highRes.severity).toBe('high');
    expect(highRes.evidence).toContain('/api/public-leak');
    expect(highRes.evidence).toContain('/api/s-maxage-leak');
    expect(JSON.stringify(highRes)).not.toContain('cache-token-A');

    const medRes = await privateCacheHeadersCheck.run(
      makeCacheCtx(['/api/missing-cache-control', '/api/missing-vary']),
    );
    expect(medRes.passed).toBe(false);
    expect(medRes.severity).toBe('medium');
    expect(medRes.evidence).toContain('/api/missing-cache-control');
    expect(medRes.evidence).toContain('/api/missing-vary');
    expect(JSON.stringify(medRes)).not.toContain('cache-token-A');

    const safeRes = await privateCacheHeadersCheck.run(
      makeCacheCtx(['/api/safe-next-dynamic', '/api/safe-private-vary']),
    );
    expect(safeRes.passed).toBe(true);
    expect(safeRes.skipped).not.toBe(true);
    expect(safeRes.severity).toBe('info');
  });

  it('redacts owned-route query values, avoids public catalog false positives, and handles __proto__ JSON keys safely', async () => {
    expect(redactRouteForDisplay('/api/orders/order-1?api_key=super_secret_qp_777')).toBe(
      '/api/orders/order-1?api_key=[REDACTED]',
    );
    expect(redactRouteForDisplay('/api/orders/order-1?baretoken')).toBe(
      '/api/orders/order-1?[REDACTED]',
    );

    const protoPayload = '{"__proto__":{"polluted":true},"id":"inv-1","total":50}';
    const protoLeak = compareOwnedResourceLeak(protoPayload, protoPayload);
    expect(protoLeak.leaked).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

    const { url } = await startMockServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const authHeader = req.headers.authorization;

      if (reqUrl.pathname === '/api/products') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, s-maxage=3600',
        });
        res.end('{"data":[{"id":"prod-1","name":"Public Widget"}]}');
        return;
      }

      if (reqUrl.pathname === '/api/products/prod-1') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, s-maxage=3600',
        });
        res.end('{"id":"prod-1","name":"Public Widget","price":25}');
        return;
      }

      if (reqUrl.pathname === '/api/private-ok') {
        if (authHeader === 'Bearer secret-A-token') {
          res.writeHead(200, {
            'content-type': 'application/json',
            'cache-control': 'private, no-store, s-maxage=0',
          });
          res.end('{"ok":true,"account":"A"}');
          return;
        }
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      if (
        reqUrl.pathname === '/api/orders/order-1' &&
        reqUrl.searchParams.get('api_key') === 'super_secret_qp_777' &&
        (authHeader === 'Bearer secret-A-token' || authHeader === 'Bearer secret-B-token')
      ) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"order-1","total":499,"owner":"user-a"}');
        return;
      }

      res.writeHead(404);
      res.end('{"error":"not found"}');
    });

    const queryLeakCtx: CheckContext = {
      targetPath: '/tmp/query-leak-mock',
      localUrl: url,
      auth: {
        userA: {
          headers: { Authorization: 'Bearer secret-A-token' },
          ownedRoutes: ['/api/orders/order-1?api_key=super_secret_qp_777'],
        },
        userB: { headers: { Authorization: 'Bearer secret-B-token' } },
      },
      discoveredRoutes: ['/api/orders/[id]'],
      discovery: makeApiDiscovery([{ path: '/api/orders/[id]', methods: ['GET'] }]),
    };

    const queryLeakRes = await idorCrossAccountCheck.run(queryLeakCtx);
    expect(queryLeakRes.passed).toBe(false);
    expect(queryLeakRes.severity).toBe('critical');
    expect(queryLeakRes.evidence).toContain('/api/orders/order-1?api_key=[REDACTED]');
    expect(queryLeakRes.affectedTarget).toContain('/api/orders/order-1?api_key=[REDACTED]');
    expect(JSON.stringify(queryLeakRes)).not.toContain('super_secret_qp_777');

    const publicCatalogCtx: CheckContext = {
      targetPath: '/tmp/public-catalog-mock',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer secret-A-token' } },
        userB: { headers: { Authorization: 'Bearer secret-B-token' } },
      },
      discoveredRoutes: ['/api/products', '/api/products/[id]', '/api/private-ok'],
      discovery: makeApiDiscovery([
        { path: '/api/products', methods: ['GET'] },
        { path: '/api/products/[id]', methods: ['GET'] },
        { path: '/api/private-ok', methods: ['GET'] },
      ]),
    };

    const publicIdorRes = await idorCrossAccountCheck.run(publicCatalogCtx);
    expect(publicIdorRes.passed).toBe(true);
    expect(publicIdorRes.skipped).toBe(true);

    const publicCacheRes = await privateCacheHeadersCheck.run(publicCatalogCtx);
    expect(publicCacheRes.passed).toBe(true);
    expect(publicCacheRes.skipped).not.toBe(true);
    expect(publicCacheRes.evidence).toContain('/api/private-ok');
    expect(publicCacheRes.evidence).not.toContain('/api/products');
  });
});

describe('Step 5 authenticated integration against test-fixtures/victim-app', () => {
  it(
    'catches victim-app Bug 2 (IDOR on /api/orders/order-1) as critical without leaking raw headers or order payload values',
    async () => {
      let server: NextJsServerHandle | undefined;
      try {
        const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
        server = await startNextJsServer({ rootDir: VICTIM_APP_DIR });

        const discoveredRoutes = Array.from(
          new Set([
            ...discovery.pageRoutes.map((route) => route.urlPath),
            ...discovery.apiRoutes.map((route) => route.urlPath),
          ]),
        );

        const ctx: CheckContext = {
          targetPath: VICTIM_APP_DIR,
          localUrl: server.url,
          serverLogs: server.logs,
          ignoredRoutes: ['/api/reset'],
          skipBrowser: true,
          auth: {
            userA: {
              headers: {
                'x-user-id': 'user-1',
                Authorization: 'Bearer secret_victim_token_A_999',
              },
              ownedRoutes: ['/api/orders/order-1'],
            },
            userB: {
              headers: {
                'x-user-id': 'user-2',
                Authorization: 'Bearer secret_victim_token_B_888',
              },
            },
          },
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        const idorResult = findResult(results, 'auth/idor-cross-account');
        expect(idorResult.passed).toBe(false);
        expect(idorResult.severity).toBe('critical');
        expect(idorResult.affectedTarget).toContain('/api/orders/order-1');
        expect(idorResult.evidence).toContain('/api/orders/order-1');

        const serializedIdor = JSON.stringify(idorResult);
        expect(serializedIdor).not.toContain('user-1');
        expect(serializedIdor).not.toContain('user-2');
        expect(serializedIdor).not.toContain('742 Evergreen Terrace');
        expect(serializedIdor).not.toContain('Private Enterprise Key');
        expect(serializedIdor).not.toContain('secret_victim_token_A_999');
        expect(serializedIdor).not.toContain('secret_victim_token_B_888');

        const cacheResult = findResult(results, 'auth/private-cache-headers');
        expect(cacheResult.passed).toBe(false);
        expect(cacheResult.severity).toBe('medium');
        expect(cacheResult.evidence).toContain('/api/orders/order-1');

        const serializedAll = JSON.stringify(results);
        expect(serializedAll).not.toContain('secret_victim_token_A_999');
        expect(serializedAll).not.toContain('secret_victim_token_B_888');

        const resetRes = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetRes.status).toBe(200);
      } finally {
        if (server !== undefined) {
          await server.stop();
        }
      }
    },
    60_000,
  );
});
