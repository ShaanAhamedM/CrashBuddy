import { join, resolve } from 'node:path';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { idorCrossAccountCheck } from '../src/checks/auth/idor-cross-account.js';
import {
  parseCacheControl,
  privateCacheHeadersCheck,
} from '../src/checks/auth/private-cache-headers.js';
import {
  areEquivalentResponses,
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
  redactAuthSecretsFromText,
  redactHeaderSummary,
  redactRouteForDisplay,
} from '../src/core/auth-config.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');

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
  await cleanupMockServers();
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
    if (parseErr instanceof Error) {
      expect(parseErr.message).toContain('invalid JSON syntax');
      expect(parseErr.message).not.toContain('super_secret_parse_leak_999');
      expect(parseErr.cause).toBeUndefined();
    }
    expect(inspect(parseErr, { depth: 5 })).not.toContain('super_secret_parse_leak_999');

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
    if (badFlagErr instanceof Error) {
      expect(badFlagErr.message).not.toContain('MissingColonSecret999');
    }

    expect(() => parseHeaderFlagValue('Authorization: bad\r\ninjection')).toThrow(
      /control characters \(CR, LF, NUL, ESC, DEL\)/,
    );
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
    expect(Object.prototype.hasOwnProperty.call({}, 'polluted')).toBe(false);
    expect('polluted' in {}).toBe(false);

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

describe('Step 5 hostile-review regression tests', () => {
  it('prevents credential leaks in JSON SyntaxError cause, fragments, error text, response headers, and crashed checks', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'syntax-near-token.json':
        '{"userA":{"headers":{"Authorization": Bearer_raw_syntax_secret_4242}}}',
    });

    let errObj: unknown;
    try {
      await loadAuthConfigFile(join(dir, 'syntax-near-token.json'));
    } catch (caught: unknown) {
      errObj = caught;
    }
    expect(errObj).toBeInstanceOf(Error);
    if (errObj instanceof Error) {
      expect(errObj.message).toContain('invalid JSON syntax');
      expect(errObj.message).not.toContain('Bearer_raw_syntax_secret_4242');
      expect(errObj.cause).toBeUndefined();
    }
    expect(inspect(errObj, { depth: 5 })).not.toContain('Bearer_raw_syntax_secret_4242');

    expect(redactRouteForDisplay('/api/orders/1#access_token=frag_secret_123')).toBe(
      '/api/orders/1#[REDACTED]',
    );
    expect(redactRouteForDisplay('/api/orders/1?api_key=qp_secret_1#token=frag_secret_2')).toBe(
      '/api/orders/1?api_key=[REDACTED]#[REDACTED]',
    );

    const authForScrub = {
      userA: {
        headers: {
          Authorization: 'Bearer jwt_secret_token_alpha_999',
          Cookie: 'sid=cookie_secret_val_777; prefs=dark',
        },
      },
      userB: {
        headers: {
          'x-api-key': 'raw_key_beta+888',
        },
      },
    };
    const dirtyMessage =
      'Failed GET http://127.0.0.1/api/orders/1?api_key=qp_secret_555#access_token=frag_secret_666 ' +
      'with token jwt_secret_token_alpha_999 cookie cookie_secret_val_777 encoded raw_key_beta%2B888 \u001b[31mred';
    const scrubbed = redactAuthSecretsFromText(dirtyMessage, authForScrub);
    expect(scrubbed).not.toContain('qp_secret_555');
    expect(scrubbed).not.toContain('frag_secret_666');
    expect(scrubbed).not.toContain('jwt_secret_token_alpha_999');
    expect(scrubbed).not.toContain('cookie_secret_val_777');
    expect(scrubbed).not.toContain('raw_key_beta');
    expect(scrubbed).not.toContain('\u001b');

    // CheckRegistry must scrub ctx.auth secrets if a check throws an uncaught error.
    const crashingRegistry = new CheckRegistry();
    crashingRegistry.register({
      id: 'auth/crash-test',
      name: 'Crashing Auth Test Plugin',
      category: 'auth',
      requiresServer: false,
      run(): Promise<CheckResult> {
        return Promise.reject(
          new Error(
            'Boom on /api/x?token=crash_qp_secret using Bearer jwt_secret_token_alpha_999',
          ),
        );
      },
    });
    const crashResults = await crashingRegistry.runAll({
      targetPath: '/tmp/crash-auth',
      auth: authForScrub,
      discoveredRoutes: [],
      discovery: makeApiDiscovery([]),
    });
    const crashEvidence = crashResults[0]?.evidence ?? '';
    expect(crashEvidence).not.toContain('crash_qp_secret');
    expect(crashEvidence).not.toContain('jwt_secret_token_alpha_999');
  });

  it('enforces strict CLI header, duplicate header, non-object JSON, and owned-route traversal validation', async () => {
    const dir = await createTempDir();
    await writeFixtureFiles(dir, {
      'array-root.json': '[]',
      'null-root.json': 'null',
      'primitive-root.json': '"hello"',
      'empty-root.json': '{}',
      'dup-headers.json': JSON.stringify({
        userA: {
          headers: {
            Authorization: 'Bearer first-token',
            authorization: 'Bearer second-token',
          },
        },
      }),
      'ansi-label.json': JSON.stringify({
        userA: {
          label: 'Primary\u001b[31mAdmin',
          headers: { Authorization: 'Bearer ok-token' },
        },
      }),
    });

    await expect(loadAuthConfigFile(join(dir, 'array-root.json'))).rejects.toThrow(/JSON object/);
    await expect(loadAuthConfigFile(join(dir, 'null-root.json'))).rejects.toThrow(/JSON object/);
    await expect(loadAuthConfigFile(join(dir, 'primitive-root.json'))).rejects.toThrow(
      /JSON object/,
    );
    await expect(loadAuthConfigFile(join(dir, 'empty-root.json'))).rejects.toThrow(
      /at least "userA" or "userB"/,
    );
    await expect(loadAuthConfigFile(join(dir, 'dup-headers.json'))).rejects.toThrow(
      /Duplicate header/,
    );

    const sanitizedLabelCfg = await loadAuthConfigFile(join(dir, 'ansi-label.json'));
    expect(sanitizedLabelCfg.userA?.label).not.toContain('\u001b');

    // Forbidden transport headers and control characters.
    expect(() => parseHeaderFlagValue('Host: evil.example')).toThrow(/Disallowed transport header/);
    expect(() => parseHeaderFlagValue('Content-Length: 42')).toThrow(/Disallowed transport header/);
    expect(() => parseHeaderFlagValue('Transfer-Encoding: chunked')).toThrow(
      /Disallowed transport header/,
    );
    expect(() => parseHeaderFlagValue('Authorization: Bearer tok\u001b[31m')).toThrow(
      /control characters/,
    );
    expect(() => parseHeaderFlagValue('Authorization: Bearer tok\u007f')).toThrow(
      /control characters/,
    );

    // Repeated Cookie flags concatenate with '; ', whereas duplicate non-Cookie CLI flags fail.
    const combinedCookies = await loadAndMergeAuthConfig({
      userAHeaders: ['Cookie: sid=abc123', 'cookie: csrf=xyz789'],
    });
    expect(combinedCookies?.userA?.headers).toEqual({
      Cookie: 'sid=abc123; csrf=xyz789',
    });

    await expect(
      loadAndMergeAuthConfig({
        userAHeaders: ['Authorization: Bearer first', 'authorization: Bearer second'],
      }),
    ).rejects.toThrow(/Duplicate header/);

    // Path traversal, encoded traversal, cross-origin URLs rejected without leaking query secrets; fragments stripped.
    expect(normalizeOwnedRoutePath('/api/orders/1?view=full#access_token=frag_999')).toBe(
      '/api/orders/1?view=full',
    );
    expect(() => normalizeOwnedRoutePath('/api/orders/../admin')).toThrow(/path-traversal/);
    expect(() => normalizeOwnedRoutePath('/api/orders/./1')).toThrow(/path-traversal/);
    expect(() => normalizeOwnedRoutePath('/api/orders/%2e%2e/admin')).toThrow(/path-traversal/);
    expect(() => normalizeOwnedRoutePath('/api/orders/%2fadmin')).toThrow(/path-traversal/);
    expect(() => normalizeOwnedRoutePath('/api/orders\\admin')).toThrow(/unsafe characters/);
    expect(() => normalizeOwnedRoutePath('//evil.com/api/orders/1')).toThrow(/relative path/);

    let traversalErr: unknown;
    try {
      normalizeOwnedRoutePath('/api/orders/../admin?api_key=traversal_secret_777');
    } catch (caught: unknown) {
      traversalErr = caught;
    }
    expect(traversalErr).toBeInstanceOf(Error);
    if (traversalErr instanceof Error) {
      expect(traversalErr.message).not.toContain('traversal_secret_777');
      expect(traversalErr.message).toContain('api_key=[REDACTED]');
    }
  });

  it('blocks traversal IDs, handles nested volatile fields, ignores shared sibling metadata & HTML login gates, and catches private non-JSON leaks', () => {
    const maliciousIdsJson = JSON.stringify({
      data: [
        { id: '.' },
        { id: '..' },
        { id: '..\\admin' },
        { id: '%2e%2e' },
        { id: '%2fsecret' },
        { id: 'bad\u0000id' },
        { id: 'safe-order-42' },
      ],
    });
    expect(extractAutoDiscoveredIds(maliciousIdsJson, 'id', 10)).toEqual(['safe-order-42']);

    // Nested volatile fields (meta.requestId, fetchedAt, nonce, array item timestamp) must not break IDOR detection.
    const nestedVolatileA = JSON.stringify({
      meta: { requestId: 'req-aaa-111', serverTime: '2026-01-01T00:00:00Z' },
      order: { id: 'ord-1', total: 500, fetchedAt: 1001, nonce: 'n1' },
    });
    const nestedVolatileB = JSON.stringify({
      meta: { requestId: 'req-bbb-222', serverTime: '2026-01-01T00:00:01Z' },
      order: { id: 'ord-1', total: 500, fetchedAt: 1002, nonce: 'n2' },
    });
    expect(compareOwnedResourceLeak(nestedVolatileA, nestedVolatileB).leaked).toBe(true);

    // Top-level object with an all-volatile nested `meta` object must still match as identical.
    const flatWithVolatileMetaA = JSON.stringify({
      meta: { requestId: 'req-1', timestamp: 100 },
      plan: 'enterprise',
      seats: 25,
    });
    const flatWithVolatileMetaB = JSON.stringify({
      meta: { requestId: 'req-2', timestamp: 200 },
      plan: 'enterprise',
      seats: 25,
    });
    expect(compareOwnedResourceLeak(flatWithVolatileMetaA, flatWithVolatileMetaB).leaked).toBe(true);

    const arrayVolatileA = JSON.stringify([
      { id: 'ord-1', total: 500, timestamp: 1001 },
    ]);
    const arrayVolatileB = JSON.stringify([
      { id: 'ord-1', total: 500, timestamp: 2002 },
    ]);
    expect(compareOwnedResourceLeak(arrayVolatileA, arrayVolatileB).leaked).toBe(true);

    // Shared sibling metadata (pagination, meta, features) must NOT false-positive when user records differ.
    const isolatedA = JSON.stringify({
      items: [{ id: 'ord-a-1', total: 100 }],
      pagination: { page: 1, limit: 20, hasMore: false },
      meta: { version: '2.0', region: 'us-east' },
      features: { darkMode: true, beta: false },
    });
    const isolatedB = JSON.stringify({
      items: [{ id: 'ord-b-9', total: 250 }],
      pagination: { page: 1, limit: 20, hasMore: false },
      meta: { version: '2.0', region: 'us-east' },
      features: { darkMode: true, beta: false },
    });
    expect(compareOwnedResourceLeak(isolatedA, isolatedB).leaked).toBe(false);

    // Soft-200 HTML login/auth-gate pages must not be treated as owned resources or IDOR leaks.
    const htmlLogin =
      '<!-- app -->\n<!DOCTYPE html><html><body><h1>Sign In</h1><form><input type="password" /></form></body></html>';
    expect(isMeaningfulOwnedResource(200, htmlLogin)).toBe(false);
    expect(compareOwnedResourceLeak(htmlLogin, htmlLogin).leaked).toBe(false);

    // Identical private non-JSON exports (CSV/text) MUST still be caught.
    const csvExport = 'order_id,customer_email,total\nord-1,alice@example.com,999.00\n';
    expect(isMeaningfulOwnedResource(200, csvExport)).toBe(true);
    expect(compareOwnedResourceLeak(csvExport, csvExport).leaked).toBe(true);

    // Public response equivalence ignores volatile fields recursively.
    expect(
      areEquivalentResponses(
        JSON.stringify({ status: 'ok', version: '1.0', meta: { requestId: 'r1', timestamp: 1 } }),
        JSON.stringify({ status: 'ok', version: '1.0', meta: { requestId: 'r2', timestamp: 2 } }),
      ),
    ).toBe(true);
  });

  it('avoids false positives on authenticated shared catalogs, validates direct ownedRoutes, and reports partial probe failures', async () => {
    const { url } = await startMockServer((req, res) => {
      const authHeader = req.headers.authorization;
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (authHeader === undefined) {
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      // Authenticated shared catalog (401 unauthenticated, identical ownerless plans for both users).
      if (reqUrl.pathname === '/api/plans') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[{"id":"pro","name":"Pro Plan","price":29}]}');
        return;
      }
      if (reqUrl.pathname === '/api/plans/pro') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"pro","name":"Pro Plan","price":29}');
        return;
      }

      // Leaky list with ownership fields exposed to both users MUST still be probed & caught.
      if (reqUrl.pathname === '/api/tickets') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[{"id":"tkt-1","userId":"acct-a","subject":"Billing"}]}');
        return;
      }
      if (reqUrl.pathname === '/api/tickets/tkt-1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"id":"tkt-1","userId":"acct-a","subject":"Billing","notes":"Private"}');
        return;
      }

      // Route where userA succeeds (isolated) and a second route where userB socket is reset.
      if (reqUrl.pathname === '/api/safe-item') {
        if (authHeader === 'Bearer tok-A-999') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"safe-1","owner":"A"}');
          return;
        }
        res.writeHead(403);
        res.end('{"error":"forbidden"}');
        return;
      }
      if (reqUrl.pathname === '/api/flaky-item') {
        if (authHeader === 'Bearer tok-A-999') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"id":"flaky-1","owner":"A"}');
          return;
        }
        if (authHeader === 'Bearer tok-B-888') {
          req.socket.destroy();
          return;
        }
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      res.writeHead(404);
      res.end('{"error":"not found"}');
    });

    // 1. Authenticated shared catalog should NOT false-positive.
    const sharedPlansRes = await idorCrossAccountCheck.run({
      targetPath: '/tmp/shared-plans',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer tok-A-999' } },
        userB: { headers: { Authorization: 'Bearer tok-B-888' } },
      },
      discoveredRoutes: ['/api/plans', '/api/plans/[id]'],
      discovery: makeApiDiscovery([
        { path: '/api/plans', methods: ['GET'] },
        { path: '/api/plans/[id]', methods: ['GET'] },
      ]),
    });
    expect(sharedPlansRes.passed).toBe(true);
    expect(sharedPlansRes.skipped).toBe(true);

    // 2. Leaky list with ownership hint (userId) MUST still be caught.
    const leakyTicketsRes = await idorCrossAccountCheck.run({
      targetPath: '/tmp/leaky-tickets',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer tok-A-999' } },
        userB: { headers: { Authorization: 'Bearer tok-B-888' } },
      },
      discoveredRoutes: ['/api/tickets', '/api/tickets/[id]'],
      discovery: makeApiDiscovery([
        { path: '/api/tickets', methods: ['GET'] },
        { path: '/api/tickets/[id]', methods: ['GET'] },
      ]),
    });
    expect(leakyTicketsRes.passed).toBe(false);
    expect(leakyTicketsRes.severity).toBe('critical');
    expect(leakyTicketsRes.evidence).toContain('/api/tickets/tkt-1');

    // 3. Direct library caller passing traversal ownedRoutes must fail validation cleanly.
    const traversalCtx: CheckContext = {
      targetPath: '/tmp/traversal-direct',
      localUrl: url,
      auth: {
        userA: {
          headers: { Authorization: 'Bearer tok-A-999' },
          ownedRoutes: ['/api/orders/../admin?api_key=direct_secret_444'],
        },
        userB: { headers: { Authorization: 'Bearer tok-B-888' } },
      },
      discoveredRoutes: [],
      discovery: makeApiDiscovery([]),
    };
    const traversalIdorRes = await idorCrossAccountCheck.run(traversalCtx);
    expect(traversalIdorRes.passed).toBe(false);
    expect(traversalIdorRes.severity).toBe('high');
    expect(JSON.stringify(traversalIdorRes)).not.toContain('direct_secret_444');

    const traversalCacheRes = await privateCacheHeadersCheck.run(traversalCtx);
    expect(traversalCacheRes.passed).toBe(false);
    expect(traversalCacheRes.severity).toBe('high');
    expect(JSON.stringify(traversalCacheRes)).not.toContain('direct_secret_444');

    // 4. Partial probe failure (socket reset on userB) must NOT silently return passed: true,
    // and must redact query secrets & auth tokens from error evidence.
    const partialFailRes = await idorCrossAccountCheck.run({
      targetPath: '/tmp/partial-fail',
      localUrl: url,
      auth: {
        userA: {
          headers: { Authorization: 'Bearer tok-A-999' },
          ownedRoutes: ['/api/safe-item', '/api/flaky-item?api_key=flaky_secret_111'],
        },
        userB: { headers: { Authorization: 'Bearer tok-B-888' } },
      },
      discoveredRoutes: [],
      discovery: makeApiDiscovery([]),
    });
    expect(partialFailRes.passed).toBe(false);
    expect(partialFailRes.severity).toBe('high');
    expect(partialFailRes.evidence).toContain('/api/flaky-item?api_key=[REDACTED]');
    expect(JSON.stringify(partialFailRes)).not.toContain('flaky_secret_111');
    expect(JSON.stringify(partialFailRes)).not.toContain('tok-A-999');
    expect(JSON.stringify(partialFailRes)).not.toContain('tok-B-888');
  });

  it('passes when userA and userB share identical plan/tenant/settings sub-objects, and fails when userA email leaks into userB response', async () => {
    const sharedPlan = { id: 'plan-pro', name: 'Pro Plan', price: 29, currency: 'USD' };
    const sharedTenant = { id: 'tenant-acme', orgId: 'org-acme', name: 'Acme Workspace' };
    const sharedOrgSettings = { id: 'settings-1', timezone: 'UTC', ssoRequired: false };
    const sharedFeatureFlags = { id: 'flags-1', newBillingUi: true };
    const sharedCurrencies = [{ id: 'USD', symbol: '$' }, { id: 'EUR', symbol: '€' }];
    const sharedBundle = { id: 'bundle-starter', title: 'Starter Add-on', seats: 5 };

    // Direct matcher check: shared plan/tenant/settings/flags/currencies without userA identity leak -> must pass.
    const unitSafe = compareOwnedResourceLeak(
      JSON.stringify({
        id: 'acct-alice',
        email: 'alice@example.com',
        name: 'Alice',
        plan: sharedPlan,
        tenant: sharedTenant,
        orgSettings: sharedOrgSettings,
        featureFlags: sharedFeatureFlags,
        currencies: sharedCurrencies,
      }),
      JSON.stringify({
        id: 'acct-bob',
        email: 'bob@example.com',
        name: 'Bob',
        plan: sharedPlan,
        tenant: sharedTenant,
        orgSettings: sharedOrgSettings,
        featureFlags: sharedFeatureFlags,
        currencies: sharedCurrencies,
      }),
    );
    expect(unitSafe.leaked).toBe(false);

    // Direct matcher check: userA's email appearing in userB's response -> must fail without echoing raw email.
    const unitEmailLeak = compareOwnedResourceLeak(
      JSON.stringify({
        id: 'acct-alice',
        email: 'alice@example.com',
        name: 'Alice',
        plan: sharedPlan,
      }),
      JSON.stringify({
        id: 'acct-bob',
        email: 'bob@example.com',
        name: 'Bob',
        billingOwnerEmail: 'alice@example.com',
        plan: sharedPlan,
      }),
    );
    expect(unitEmailLeak.leaked).toBe(true);
    if (unitEmailLeak.leaked) {
      expect(unitEmailLeak.structuralProof).not.toContain('alice@example.com');
    }

    const { url } = await startMockServer((req, res) => {
      const authHeader = req.headers.authorization;
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (authHeader !== 'Bearer user-a-tok' && authHeader !== 'Bearer user-b-tok') {
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      const isUserA = authHeader === 'Bearer user-a-tok';

      // Collection listing where both users have their own items sharing `plan` and a custom `bundle` sub-object.
      if (reqUrl.pathname === '/api/subscriptions') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              isUserA
                ? {
                    id: 'sub-alice',
                    userId: 'usr-alice',
                    email: 'alice@example.com',
                    plan: sharedPlan,
                    bundle: sharedBundle,
                  }
                : {
                    id: 'sub-bob',
                    userId: 'usr-bob',
                    email: 'bob@example.com',
                    plan: sharedPlan,
                    bundle: sharedBundle,
                  },
            ],
          }),
        );
        return;
      }

      // Safe detail endpoint: userB does not get Alice's subscription, only their own fallback + shared plan/bundle.
      if (reqUrl.pathname === '/api/subscriptions/sub-alice') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            isUserA
              ? {
                  subscription: { id: 'sub-alice', userId: 'usr-alice', email: 'alice@example.com' },
                  plan: sharedPlan,
                  tenant: sharedTenant,
                  bundle: sharedBundle,
                }
              : {
                  subscription: { id: 'sub-bob', userId: 'usr-bob', email: 'bob@example.com' },
                  plan: sharedPlan,
                  tenant: sharedTenant,
                  bundle: sharedBundle,
                },
          ),
        );
        return;
      }

      // Leaky endpoint: userB gets their own view ID, shared plan, AND userA's email leaked inside `ownerContact`.
      if (reqUrl.pathname === '/api/workspaces/ws-alice') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            isUserA
              ? {
                  id: 'view-a',
                  email: 'alice@example.com',
                  name: 'Alice',
                  plan: sharedPlan,
                }
              : {
                  id: 'view-b',
                  email: 'bob@example.com',
                  name: 'Bob',
                  ownerContact: { email: 'alice@example.com' },
                  plan: sharedPlan,
                },
          ),
        );
        return;
      }

      res.writeHead(404);
      res.end('{"error":"not found"}');
    });

    // 1. Shared plan/tenant/bundle sub-object fixture -> MUST PASS (and not skip).
    const sharedPlanRes = await idorCrossAccountCheck.run({
      targetPath: '/tmp/shared-plan-safe',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer user-a-tok' } },
        userB: { headers: { Authorization: 'Bearer user-b-tok' } },
      },
      discoveredRoutes: ['/api/subscriptions', '/api/subscriptions/[id]'],
      discovery: makeApiDiscovery([
        { path: '/api/subscriptions', methods: ['GET'] },
        { path: '/api/subscriptions/[id]', methods: ['GET'] },
      ]),
    });
    expect(sharedPlanRes.passed).toBe(true);
    expect(sharedPlanRes.skipped).not.toBe(true);
    expect(sharedPlanRes.severity).toBe('info');

    // 2. Fixture where userA's email appears in userB's response -> MUST FAIL (critical) without leaking raw email.
    const emailLeakRes = await idorCrossAccountCheck.run({
      targetPath: '/tmp/email-leak-fail',
      localUrl: url,
      auth: {
        userA: {
          headers: { Authorization: 'Bearer user-a-tok' },
          ownedRoutes: ['/api/workspaces/ws-alice'],
        },
        userB: { headers: { Authorization: 'Bearer user-b-tok' } },
      },
      discoveredRoutes: ['/api/workspaces/[id]'],
      discovery: makeApiDiscovery([{ path: '/api/workspaces/[id]', methods: ['GET'] }]),
    });
    expect(emailLeakRes.passed).toBe(false);
    expect(emailLeakRes.severity).toBe('critical');
    expect(emailLeakRes.evidence).toContain('/api/workspaces/ws-alice');
    expect(JSON.stringify(emailLeakRes)).not.toContain('alice@example.com');
    expect(JSON.stringify(emailLeakRes)).not.toContain('user-a-tok');
    expect(JSON.stringify(emailLeakRes)).not.toContain('user-b-tok');
  });

  it('still reports a leaked order when every value in it also appears somewhere in userB\'s own listing', async () => {
    // Small sequential ids and tiny quantities collide easily. The target id must always count as new information.
    const { url } = await startMockServer((req, res) => {
      const authHeader = req.headers.authorization;
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

      if (authHeader !== 'Bearer user-a-tok' && authHeader !== 'Bearer user-b-tok') {
        res.writeHead(401);
        res.end('{"error":"unauthorized"}');
        return;
      }

      const isUserA = authHeader === 'Bearer user-a-tok';
      res.writeHead(200, { 'content-type': 'application/json' });

      if (reqUrl.pathname === '/api/orders') {
        res.end(
          JSON.stringify({
            data: [
              isUserA
                ? { id: 1, quantity: 1, status: 'paid' }
                : { id: 2, quantity: 1, status: 'paid' },
            ],
          }),
        );
        return;
      }

      if (reqUrl.pathname === '/api/orders/1') {
        // IDOR: userB receives userA's order exactly as userA does.
        res.end(JSON.stringify({ id: 1, quantity: 1, status: 'paid' }));
        return;
      }

      res.writeHead(404);
      res.end('{"error":"not found"}');
    });

    const result = await idorCrossAccountCheck.run({
      targetPath: '/tmp/idor-colliding-values',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer user-a-tok' } },
        userB: { headers: { Authorization: 'Bearer user-b-tok' } },
      },
      discoveredRoutes: ['/api/orders', '/api/orders/[id]'],
      discovery: makeApiDiscovery([
        { path: '/api/orders', methods: ['GET'] },
        { path: '/api/orders/[id]', methods: ['GET'] },
      ]),
    });

    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.evidence).toContain('/api/orders/1');
  });

  it('parses RFC 9111 Cache-Control accurately, catches CDN override headers, respects dynamic public routes, and fails on probe errors', async () => {
    // Unit tests for parseCacheControl edge cases.
    const quotedComma = parseCacheControl('private="Set-Cookie, Authorization", max-age="60"');
    expect(quotedComma.directives).toEqual([
      { name: 'private', value: 'Set-Cookie, Authorization' },
      { name: 'max-age', value: '60' },
    ]);
    expect(quotedComma.hasUnqualifiedPrivate).toBe(false);
    expect(quotedComma.hasPositiveCaching).toBe(true);

    const emptyPrivate = parseCacheControl('private=""');
    expect(emptyPrivate.hasUnqualifiedPrivate).toBe(false);

    const upperCasePublic = parseCacheControl('PUBLIC, S-MAXAGE="120"');
    expect(upperCasePublic.hasPublic).toBe(true);
    expect(upperCasePublic.hasPositiveSMaxAge).toBe(true);

    const dupSMaxAge = parseCacheControl('s-maxage=60, s-maxage=0');
    expect(dupSMaxAge.hasPositiveSMaxAge).toBe(true);

    const zeroSMaxAgeAndSwr = parseCacheControl('private, s-maxage=0, stale-while-revalidate=0');
    expect(zeroSMaxAgeAndSwr.hasUnqualifiedPrivate).toBe(true);
    expect(zeroSMaxAgeAndSwr.hasPositiveSMaxAge).toBe(false);
    expect(zeroSMaxAgeAndSwr.hasPositiveCaching).toBe(false);

    const noCacheOnly = parseCacheControl('no-cache');
    expect(noCacheOnly.hasUnqualifiedPrivate).toBe(false);
    expect(noCacheOnly.hasNoStore).toBe(false);
    expect(noCacheOnly.hasPositiveCaching).toBe(false);

    let healthCounter = 0;
    const { url } = await startMockServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const authHeader = req.headers.authorization;

      // Public route with volatile timestamp/requestId (returns 200 to everyone).
      if (reqUrl.pathname === '/api/health') {
        healthCounter += 1;
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'public, max-age=30',
        });
        res.end(
          JSON.stringify({
            status: 'ok',
            timestamp: Date.now() + healthCounter,
            requestId: `req-${String(healthCounter)}`,
          }),
        );
        return;
      }

      if (authHeader !== 'Bearer secret-cache-token-A') {
        res.writeHead(401);
        res.end('Unauthorized');
        return;
      }

      if (reqUrl.pathname === '/api/field-private') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private="Set-Cookie, Authorization", max-age=60',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/vercel-cdn-override') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
          'vercel-cdn-cache-control': 'public, s-maxage=60',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/cdn-override-echo') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, no-store',
          'cdn-cache-control': 'max-age=300, token=secret-cache-token-A',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/no-cache-only') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'no-cache',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/private-no-cache') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, no-cache',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/private-smaxage-zero') {
        res.writeHead(200, {
          'content-type': 'application/json',
          'cache-control': 'private, s-maxage=0, stale-while-revalidate=0',
        });
        res.end('{"account":"A"}');
        return;
      }

      if (reqUrl.pathname === '/api/cache-flaky') {
        req.socket.destroy();
        return;
      }

      res.writeHead(404);
      res.end('Not Found');
    });

    const makeCtx = (paths: readonly string[]): CheckContext => ({
      targetPath: '/tmp/cache-regressions',
      localUrl: url,
      auth: {
        userA: { headers: { Authorization: 'Bearer secret-cache-token-A' } },
      },
      discoveredRoutes: paths,
      discovery: makeApiDiscovery(paths.map((path) => ({ path, methods: ['GET'] }))),
    });

    // Field-qualified private="Set-Cookie, Authorization", max-age=60 -> high.
    const fieldPrivRes = await privateCacheHeadersCheck.run(makeCtx(['/api/field-private']));
    expect(fieldPrivRes.passed).toBe(false);
    expect(fieldPrivRes.severity).toBe('high');

    // Vercel-CDN-Cache-Control and CDN-Cache-Control overrides -> high, with token scrubbed if echoed.
    const cdnRes = await privateCacheHeadersCheck.run(
      makeCtx(['/api/vercel-cdn-override', '/api/cdn-override-echo']),
    );
    expect(cdnRes.passed).toBe(false);
    expect(cdnRes.severity).toBe('high');
    expect(cdnRes.evidence).toContain('vercel-cdn-cache-control');
    expect(cdnRes.evidence).toContain('cdn-cache-control');
    expect(JSON.stringify(cdnRes)).not.toContain('secret-cache-token-A');

    // `no-cache` alone without `private` or `no-store` -> medium.
    const noCacheOnlyRes = await privateCacheHeadersCheck.run(makeCtx(['/api/no-cache-only']));
    expect(noCacheOnlyRes.passed).toBe(false);
    expect(noCacheOnlyRes.severity).toBe('medium');

    // `private, no-cache`, `private, s-maxage=0, stale-while-revalidate=0`, and dynamic public `/api/health` -> pass!
    const safeAndPublicRes = await privateCacheHeadersCheck.run(
      makeCtx(['/api/health', '/api/private-no-cache', '/api/private-smaxage-zero']),
    );
    expect(safeAndPublicRes.passed).toBe(true);
    expect(safeAndPublicRes.skipped).not.toBe(true);
    expect(safeAndPublicRes.evidence).toContain('/api/private-no-cache');
    expect(safeAndPublicRes.evidence).toContain('/api/private-smaxage-zero');
    expect(safeAndPublicRes.evidence).not.toContain('/api/health');

    // Partial probe failure must fail with high severity instead of silently passing.
    const flakyCacheRes = await privateCacheHeadersCheck.run(
      makeCtx(['/api/private-no-cache', '/api/cache-flaky']),
    );
    expect(flakyCacheRes.passed).toBe(false);
    expect(flakyCacheRes.severity).toBe('high');
    expect(flakyCacheRes.evidence).toContain('/api/cache-flaky');
    expect(JSON.stringify(flakyCacheRes)).not.toContain('secret-cache-token-A');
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
