import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDefaultChecks } from '../src/checks/index.js';
import { corsAndHeadersCheck } from '../src/checks/runtime/cors-and-headers.js';
import { failOpenProxyBypassCheck } from '../src/checks/runtime/fail-open-proxy-bypass.js';
import { malformedJsonStackLeakCheck } from '../src/checks/runtime/malformed-json-stack-leak.js';
import { openAdminRoutesCheck } from '../src/checks/runtime/open-admin-routes.js';
import { unverifiedWebhooksCheck } from '../src/checks/runtime/unverified-webhooks.js';
import { STACK_TRACE_MARKER_RE, STRONG_STACK_TRACE_MARKER_RE } from '../src/checks/stack-trace.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');

function makeDiscovery(rootDir: string, overrides: Partial<DiscoveredProject> = {}): DiscoveredProject {
  return {
    ...createEmptyDiscovery(rootDir),
    isNextJs: true,
    routerType: 'app',
    ...overrides,
  };
}

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const match = results.find((result) => result.id === id);
  expect(match, `Expected check result for ${id}`).toBeDefined();
  if (match === undefined) {
    throw new Error(`Missing check result for ${id}`);
  }
  return match;
}

afterEach(async () => {
  await cleanupMockServers();
  await cleanupTempDirs();
});

describe('runtime checks without a running server (--no-server)', () => {
  it('skips cleanly with info severity when localUrl is absent', async () => {
    const ctx: CheckContext = {
      targetPath: '/tmp/no-server',
      discoveredRoutes: [],
      discovery: createEmptyDiscovery('/tmp/no-server'),
    };

    const runtimeChecks = [
      openAdminRoutesCheck,
      unverifiedWebhooksCheck,
      failOpenProxyBypassCheck,
      malformedJsonStackLeakCheck,
      corsAndHeadersCheck,
    ];

    for (const check of runtimeChecks) {
      const result = await check.run(ctx);
      expect(result.passed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.severity).toBe('info');
    }
  });
});

describe('runtime check regression tests against isolated mock servers', () => {
  it('open-admin-routes materializes /admin/[id], catches 204, skips unsafe POST without probing, ignores /admin/login, and honors ignoredRoutes', async () => {
    const probedPaths: string[] = [];
    const { url } = await startMockServer((req, res) => {
      probedPaths.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
      if (req.url === '/admin/1') {
        res.writeHead(200);
        res.end('admin item');
        return;
      }
      if (req.url === '/api/admin/empty' && req.method === 'GET') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/api/admin/audit' && req.method === 'POST') {
        res.writeHead(201);
        res.end('created');
        return;
      }
      if (req.url === '/admin/login') {
        res.writeHead(200);
        res.end('login form');
        return;
      }
      res.writeHead(401);
      res.end('unauthorized');
    });

    const ctx: CheckContext = {
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/admin/[id]', '/admin/login', '/api/admin/empty', '/api/admin/audit', '/api/admin/ignored'],
      ignoredRoutes: ['/api/admin/ignored'],
      discovery: makeDiscovery('/tmp/app', {
        pageRoutes: [
          { urlPath: '/admin/[id]', filePath: 'app/admin/[id]/page.tsx', router: 'app', isDynamic: true },
          { urlPath: '/admin/login', filePath: 'app/admin/login/page.tsx', router: 'app', isDynamic: false },
        ],
        apiRoutes: [
          { urlPath: '/api/admin/empty', filePath: 'app/api/admin/empty/route.ts', router: 'app', methods: ['GET'] },
          { urlPath: '/api/admin/audit', filePath: 'app/api/admin/audit/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/admin/ignored', filePath: 'app/api/admin/ignored/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    };

    const result = await openAdminRoutesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(probedPaths).toEqual(['GET /admin/1', 'GET /api/admin/empty']);
    expect(result.evidence).toContain('GET /admin/1 -> HTTP 200');
    expect(result.evidence).toContain('GET /api/admin/empty -> HTTP 204');
    expect(result.evidence).toContain('not probed (no safe method): POST /api/admin/audit');
    expect(result.affectedTarget).not.toContain('/api/admin/audit');
    expect(result.evidence).not.toContain('/admin/login');
  });

  it('open-admin-routes never sends DELETE/POST/PUT/PATCH, probes HEAD where present, and passes soft-200 HTML sign-in pages without admin data', async () => {
    const receivedRequests: string[] = [];
    const { url } = await startMockServer((req, res) => {
      receivedRequests.push(`${req.method ?? ''} ${req.url ?? ''}`);
      if (req.url === '/admin') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(
          '<!DOCTYPE html><html><body><h1>Admin Portal</h1><form><input type="email" /><input type="password" name="pw" /><button>Continue</button></form></body></html>',
        );
        return;
      }
      if (req.url === '/admin/magic') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body><h2>Please sign in</h2><form><input type="email" /><button>Log in</button></form></body></html>');
        return;
      }
      if (req.url === '/api/admin/ping' && req.method === 'HEAD') {
        res.writeHead(401);
        res.end();
        return;
      }
      // If any unsafe method were ever sent, return 200 so a bug would loudly surface.
      res.writeHead(200);
      res.end('mutated!');
    });

    const passCtx: CheckContext = {
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/admin', '/admin/magic', '/api/admin/users/[id]', '/api/admin/sync', '/api/admin/ping'],
      discovery: makeDiscovery('/tmp/app', {
        pageRoutes: [
          { urlPath: '/admin', filePath: 'app/admin/page.tsx', router: 'app', isDynamic: false },
          { urlPath: '/admin/magic', filePath: 'app/admin/magic/page.tsx', router: 'app', isDynamic: false },
        ],
        apiRoutes: [
          {
            urlPath: '/api/admin/users/[id]',
            filePath: 'app/api/admin/users/[id]/route.ts',
            router: 'app',
            methods: ['DELETE', 'PUT', 'PATCH'],
          },
          {
            urlPath: '/api/admin/sync',
            filePath: 'app/api/admin/sync/route.ts',
            router: 'app',
            methods: ['POST'],
          },
          {
            urlPath: '/api/admin/ping',
            filePath: 'app/api/admin/ping/route.ts',
            router: 'app',
            methods: ['HEAD'],
          },
        ],
      }),
    };

    const passResult = await openAdminRoutesCheck.run(passCtx);
    expect(passResult.passed).toBe(true);
    expect(passResult.severity).toBe('info');
    expect(receivedRequests).toEqual(['GET /admin', 'GET /admin/magic', 'HEAD /api/admin/ping']);
    expect(passResult.evidence).toContain('sign-in page served with 200');
    expect(passResult.evidence).toContain('not probed (no safe method): DELETE /api/admin/users/[id]');
    expect(passResult.evidence).toContain('not probed (no safe method): PUT /api/admin/users/[id]');
    expect(passResult.evidence).toContain('not probed (no safe method): PATCH /api/admin/users/[id]');
    expect(passResult.evidence).toContain('not probed (no safe method): POST /api/admin/sync');

    // Also verify when ONLY non-safe admin API routes exist, none are probed and the check passes.
    receivedRequests.length = 0;
    const unsafeOnlyResult = await openAdminRoutesCheck.run({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/api/admin/users/[id]'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          {
            urlPath: '/api/admin/users/[id]',
            filePath: 'app/api/admin/users/[id]/route.ts',
            router: 'app',
            methods: ['DELETE'],
          },
        ],
      }),
    });
    expect(unsafeOnlyResult.passed).toBe(true);
    expect(receivedRequests).toEqual([]);
    expect(unsafeOnlyResult.evidence).toContain('not probed (no safe method): DELETE /api/admin/users/[id]');

    // Verify an HTML 200 page that has a password input AND admin data table is STILL flagged as exposed.
    const leakyAdminServer = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<html><body><h1>Admin Users Directory</h1><table><tr><th>Email</th><th>Role</th></tr><tr><td>a@b.com</td><td>admin</td></tr></table><form><input type="password" /></form></body></html>',
      );
    });
    const leakyResult = await openAdminRoutesCheck.run({
      targetPath: '/tmp/app',
      localUrl: leakyAdminServer.url,
      discoveredRoutes: ['/admin'],
      discovery: makeDiscovery('/tmp/app', {
        pageRoutes: [{ urlPath: '/admin', filePath: 'app/admin/page.tsx', router: 'app', isDynamic: false }],
      }),
    });
    expect(leakyResult.passed).toBe(false);
    expect(leakyResult.severity).toBe('critical');
  });

  it('unverified-webhooks handles non-JSON/204/415 form webhooks and sanitizes terminal control sequences', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/api/webhooks/plain') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('accepted \u001b[31mRAW_ANSI\u001b[0m');
        return;
      }
      if (req.url === '/api/webhooks/empty') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.url === '/api/webhooks/form') {
        if (req.headers['content-type']?.includes('application/x-www-form-urlencoded') === true) {
          res.writeHead(200, { 'content-type': 'text/xml' });
          res.end('<Response/>');
        } else {
          res.writeHead(415);
          res.end('Unsupported Media Type');
        }
        return;
      }
      res.writeHead(401);
      res.end();
    });

    const ctx: CheckContext = {
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/api/webhooks/plain', '/api/webhooks/empty', '/api/webhooks/form'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          { urlPath: '/api/webhooks/plain', filePath: 'app/api/webhooks/plain/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/webhooks/empty', filePath: 'app/api/webhooks/empty/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/webhooks/form', filePath: 'app/api/webhooks/form/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    };

    const result = await unverifiedWebhooksCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.evidence).toContain('POST /api/webhooks/plain -> HTTP 200');
    expect(result.evidence).toContain('POST /api/webhooks/empty -> HTTP 204 (empty body)');
    expect(result.evidence).toContain('POST /api/webhooks/form -> HTTP 200 (text/xml: <Response/>)');
    expect(result.evidence).not.toContain('\u001b');
  });

  it('fail-open-proxy-bypass extracts custom headers from proxyFile, tests standard wordlist, and catches POST-only 401->405 bypasses', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'src/middleware.ts': [
        'export function middleware(req: Request) {',
        '  if (req.headers.get("x-corp-override") === "allow-all") return;',
        '}',
      ].join('\n'),
    });

    const { url } = await startMockServer((req, res) => {
      const bypassedCustom = req.headers['x-corp-override'] === 'allow-all';
      const bypassedOrigUrl = req.headers['x-original-url'] === '/';

      if (req.url === '/portal') {
        if (bypassedCustom) {
          res.writeHead(200);
          res.end('secret portal');
        } else {
          res.writeHead(401);
          res.end('blocked');
        }
        return;
      }

      if (req.url === '/api/mutate-only') {
        if (bypassedOrigUrl) {
          res.writeHead(405);
          res.end('Method Not Allowed');
        } else {
          res.writeHead(403);
          res.end('blocked by middleware');
        }
        return;
      }

      res.writeHead(200);
      res.end('public');
    });

    const ctx: CheckContext = {
      targetPath: root,
      localUrl: url,
      discoveredRoutes: ['/portal', '/api/mutate-only'],
      discovery: makeDiscovery(root, {
        proxyFile: 'src/middleware.ts',
        pageRoutes: [
          { urlPath: '/portal', filePath: 'src/app/portal/page.tsx', router: 'app', isDynamic: false },
        ],
        apiRoutes: [
          { urlPath: '/api/mutate-only', filePath: 'src/app/api/mutate-only/route.ts', router: 'app', methods: ['POST'] },
        ],
      }),
    };

    const result = await failOpenProxyBypassCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.evidence).toContain('x-corp-override: allow-all');
    expect(result.evidence).toContain('x-original-url: /');
    expect(result.evidence).toContain('flipped from HTTP 403 to 405');
    expect(result.fixHint).not.toContain('x-internal-bypass');
  });

  it('malformed-json-stack-leak checks all mutation methods, respects ignoredRoutes (no /api/reset hardcoding), and avoids prose false positives', async () => {
    const probed: string[] = [];
    const { url } = await startMockServer((req, res) => {
      probed.push(`${req.method ?? ''} ${req.url ?? ''}`);
      if (req.url === '/api/items' && req.method === 'POST') {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('Validation failed:\n  at least 3 characters required');
        return;
      }
      if (req.url === '/api/items' && req.method === 'PATCH') {
        res.writeHead(500);
        res.end('Internal crash');
        return;
      }
      if (req.url === '/api/reset') {
        res.writeHead(500);
        res.end('reset crashed');
        return;
      }
      res.writeHead(400);
      res.end('bad json');
    });

    const discovery = makeDiscovery('/tmp/app', {
      apiRoutes: [
        { urlPath: '/api/items', filePath: 'app/api/items/route.ts', router: 'app', methods: ['POST', 'PATCH'] },
        { urlPath: '/api/reset', filePath: 'app/api/reset/route.ts', router: 'app', methods: ['POST'] },
        { urlPath: '/api/skip-me', filePath: 'app/api/skip-me/route.ts', router: 'app', methods: ['POST'] },
      ],
    });

    // Without ignoring /api/reset, it IS probed (no hardcoded shortcut); /api/skip-me IS ignored.
    const result = await malformedJsonStackLeakCheck.run({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/api/items', '/api/reset', '/api/skip-me'],
      ignoredRoutes: ['/api/skip-me'],
      discovery,
    });

    expect(result.passed).toBe(false);
    expect(probed).toEqual(['POST /api/items', 'PATCH /api/items', 'POST /api/reset']);
    // POST /api/items returned 400 with plain prose containing "\n  at least 3" — must NOT false-positive.
    expect(result.evidence).not.toContain('POST /api/items');
    expect(result.evidence).toContain('PATCH /api/items');
    expect(result.evidence).toContain('POST /api/reset');
  });

  it('malformed-json-stack-leak rates error-name-only 400 bodies as medium and strong stack markers as high', async () => {
    expect(STACK_TRACE_MARKER_RE.test('{"error":"SyntaxError: Unexpected token"}')).toBe(true);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('{"error":"SyntaxError: Unexpected token"}')).toBe(false);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('{"error":"TypeError: invalid input"}')).toBe(false);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('at parseBody (/app/src/route.ts:14:9)')).toBe(true);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('/var/task/node_modules/next/dist/server.js')).toBe(true);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('/app/.next/server/app/api/route.js')).toBe(true);
    expect(STRONG_STACK_TRACE_MARKER_RE.test('webpack-internal:///(rsc)/./src/route.ts')).toBe(true);

    const nameOnlyServer = await startMockServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'SyntaxError: Unexpected token b in JSON at position 1' }));
    });

    const singleApiDiscovery = makeDiscovery('/tmp/app', {
      apiRoutes: [
        { urlPath: '/api/parse', filePath: 'app/api/parse/route.ts', router: 'app', methods: ['POST'] },
      ],
    });

    const mediumRes = await malformedJsonStackLeakCheck.run({
      targetPath: '/tmp/app',
      localUrl: nameOnlyServer.url,
      discoveredRoutes: ['/api/parse'],
      discovery: singleApiDiscovery,
    });
    expect(mediumRes.passed).toBe(false);
    expect(mediumRes.severity).toBe('medium');
    expect(mediumRes.evidence).toContain('POST /api/parse');
    expect(mediumRes.fixHint).toMatch(/error class name leaks implementation details/i);

    const strongFrameServer = await startMockServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'SyntaxError: Unexpected token b\n    at POST (webpack-internal:///(rsc)/./src/app/api/parse/route.ts:10:15)',
        }),
      );
    });

    const highRes = await malformedJsonStackLeakCheck.run({
      targetPath: '/tmp/app',
      localUrl: strongFrameServer.url,
      discoveredRoutes: ['/api/parse'],
      discovery: singleApiDiscovery,
    });
    expect(highRes.passed).toBe(false);
    expect(highRes.severity).toBe('high');
    expect(highRes.evidence).toContain('stack trace markers in body');
  });

  it('cors-and-headers tests OPTIONS-only routes, validates nosniff value, and sanitizes header values', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        // Send raw HTTP bytes containing 8-bit C1 CSI control byte (0x9B), which is legal
        // obs-text on the wire and dangerous in terminals unless sanitized.
        const rawResponse = Buffer.concat([
          Buffer.from('HTTP/1.1 200 OK\r\nX-Powered-By: Next.js ', 'latin1'),
          Buffer.from([0x9b]),
          Buffer.from(
            '31mINJECTED\r\nX-Content-Type-Options: invalid-value\r\nX-Frame-Options: DENY\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhome',
            'latin1',
          ),
        ]);
        req.socket.end(rawResponse);
        return;
      }
      if (req.url === '/api/preflight' && req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-credentials': 'true',
        });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end();
    });

    const result = await corsAndHeadersCheck.run({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/', '/api/preflight'],
      discovery: makeDiscovery('/tmp/app', {
        apiRoutes: [
          {
            urlPath: '/api/preflight',
            filePath: 'app/api/preflight/route.ts',
            router: 'app',
            methods: ['POST', 'OPTIONS'],
          },
        ],
      }),
    });

    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('OPTIONS /api/preflight');
    expect(result.evidence).toContain('X-Content-Type-Options: nosniff');
    expect(result.evidence).toContain('\\u{9b}');
    expect(result.evidence).not.toContain('\u009b');
  });

  it('cors-and-headers words its advice for the project stack and flags any X-Powered-By', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'x-powered-by': 'Express' });
      res.end('home');
    });
    const context = (discovery: DiscoveredProject): CheckContext => ({
      targetPath: '/tmp/app',
      localUrl: url,
      discoveredRoutes: ['/'],
      discovery,
    });

    const express = await corsAndHeadersCheck.run(context(createEmptyDiscovery('/tmp/app')));
    expect(express.passed).toBe(false);
    expect(express.evidence).toContain('X-Powered-By "Express" exposed');
    expect(express.fixHint).toContain('helmet for Express');
    expect(express.fixHint).not.toContain('next.config.ts');
    expect(express.summary).not.toContain('Next.js');

    const next = await corsAndHeadersCheck.run(context(makeDiscovery('/tmp/app')));
    expect(next.fixHint).toContain('next.config.ts');
  });

  it('surfaces partial network/probe errors instead of falsely returning passed: true', async () => {
    let requestCount = 0;
    const { url } = await startMockServer((req, res) => {
      requestCount += 1;
      if (req.url === '/secret') {
        if (requestCount === 1) {
          res.writeHead(401);
          res.end('blocked');
          return;
        }
        // Abruptly destroy the socket during bypass probes so probeHttp errors out.
        req.socket.destroy();
        return;
      }
      res.writeHead(200);
      res.end();
    });

    const root = await createTempDir();
    await writeFixtureFiles(root, { 'middleware.ts': 'export function middleware() {}\n' });

    const result = await failOpenProxyBypassCheck.run({
      targetPath: root,
      localUrl: url,
      discoveredRoutes: ['/secret'],
      discovery: makeDiscovery(root, {
        proxyFile: 'middleware.ts',
        pageRoutes: [{ urlPath: '/secret', filePath: 'app/secret/page.tsx', router: 'app', isDynamic: false }],
      }),
    });

    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.summary).toContain('probe error');
  });
});

describe('Step 4A checks integration against test-fixtures/victim-app', () => {
  it(
    'detects planted Bugs 1, 3, 4, 7, 9, 10, and 11 with concrete proof using generic checks',
    async () => {
      const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
      expect(discovery.isNextJs).toBe(true);

      let server: NextJsServerHandle | undefined;

      try {
        server = await startNextJsServer({
          rootDir: VICTIM_APP_DIR,
          startupTimeoutMs: 30_000,
        });

        const resetBefore = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetBefore.status).toBe(200);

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
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        const sanity = findResult(results, 'config/workspace-sanity');
        expect(sanity.passed).toBe(true);

        // Bug 1: Open Admin page and API
        const openAdmin = findResult(results, 'auth/open-admin-routes');
        expect(openAdmin.passed).toBe(false);
        expect(openAdmin.severity).toBe('critical');
        expect(openAdmin.evidence).toContain('/admin');
        expect(openAdmin.evidence).toContain('/api/admin/users');

        // Bug 3: Unprotected Server Action
        const serverActions = findResult(results, 'auth/unprotected-server-actions');
        expect(serverActions.passed).toBe(false);
        expect(serverActions.severity).toBe('high');
        expect(serverActions.evidence).toContain('src/app/actions.ts');
        expect(serverActions.evidence).toContain('promoteToAdmin');

        // Bug 4: Unverified Payment Webhook
        const webhooks = findResult(results, 'auth/unverified-webhooks');
        expect(webhooks.passed).toBe(false);
        expect(webhooks.severity).toBe('critical');
        expect(webhooks.evidence).toContain('/api/webhooks/stripe');

        // Bug 7: Unhandled 500 + Stack Trace Leak
        const malformedJson = findResult(results, 'chaos/malformed-json-stack-leak');
        expect(malformedJson.passed).toBe(false);
        expect(malformedJson.severity).toBe('high');
        expect(malformedJson.evidence).toContain('/api/feedback');

        // Bug 9: Fail-Open Proxy Bypass (discovered dynamically by parsing src/proxy.ts)
        const proxyBypass = findResult(results, 'auth/fail-open-proxy-bypass');
        expect(proxyBypass.passed).toBe(false);
        expect(proxyBypass.severity).toBe('critical');
        expect(proxyBypass.evidence).toContain('/secret-dashboard');
        expect(proxyBypass.evidence).toContain('x-internal-bypass');

        // Bug 10: Leaked Client Secrets (key names only, never secret values)
        const leakedSecrets = findResult(results, 'config/leaked-client-secrets');
        expect(leakedSecrets.passed).toBe(false);
        expect(leakedSecrets.severity).toBe('critical');
        expect(leakedSecrets.evidence).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
        expect(leakedSecrets.evidence).toContain('NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY');
        expect(JSON.stringify(results)).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');

        // Bug 11: Bad CORS & Missing Security Headers
        const corsHeaders = findResult(results, 'config/cors-and-headers');
        expect(corsHeaders.passed).toBe(false);
        expect(corsHeaders.severity).toBe('high');
        expect(corsHeaders.evidence).toContain('/api/profile');
        expect(corsHeaders.evidence).toContain('Access-Control-Allow-Origin');

        const resetAfter = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetAfter.status).toBe(200);
      } finally {
        if (server !== undefined) {
          await server.stop();
        }
      }
    },
    60_000,
  );
});
