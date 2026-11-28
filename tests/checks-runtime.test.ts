import { createServer, type RequestListener, type Server } from 'node:http';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { registerDefaultChecks } from '../src/checks/index.js';
import { corsAndHeadersCheck } from '../src/checks/runtime/cors-and-headers.js';
import { failOpenProxyBypassCheck } from '../src/checks/runtime/fail-open-proxy-bypass.js';
import { malformedJsonStackLeakCheck } from '../src/checks/runtime/malformed-json-stack-leak.js';
import { openAdminRoutesCheck } from '../src/checks/runtime/open-admin-routes.js';
import { unverifiedWebhooksCheck } from '../src/checks/runtime/unverified-webhooks.js';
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
): Promise<{ readonly url: string }> {
  const server = createServer(handler);
  activeMockServers.push(server);
  const port = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (addr === null || typeof addr !== 'object') {
        rejectPort(new Error('Expected TCP address'));
        return;
      }
      resolvePort(addr.port);
    });
  });
  return { url: `http://127.0.0.1:${port}` };
}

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
  while (activeMockServers.length > 0) {
    const server = activeMockServers.pop();
    if (server !== undefined && server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }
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
  it('open-admin-routes materializes /admin/[id], catches 201/204, ignores /admin/login, and honors ignoredRoutes', async () => {
    const probedPaths: string[] = [];
    const { url } = await startMockServer((req, res) => {
      probedPaths.push(`${req.method ?? 'GET'} ${req.url ?? ''}`);
      if (req.url === '/admin/1') {
        res.writeHead(200);
        res.end('admin item');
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
      discoveredRoutes: ['/admin/[id]', '/admin/login', '/api/admin/audit', '/api/admin/ignored'],
      ignoredRoutes: ['/api/admin/ignored'],
      discovery: makeDiscovery('/tmp/app', {
        pageRoutes: [
          { urlPath: '/admin/[id]', filePath: 'app/admin/[id]/page.tsx', router: 'app', isDynamic: true },
          { urlPath: '/admin/login', filePath: 'app/admin/login/page.tsx', router: 'app', isDynamic: false },
        ],
        apiRoutes: [
          { urlPath: '/api/admin/audit', filePath: 'app/api/admin/audit/route.ts', router: 'app', methods: ['POST'] },
          { urlPath: '/api/admin/ignored', filePath: 'app/api/admin/ignored/route.ts', router: 'app', methods: ['GET'] },
        ],
      }),
    };

    const result = await openAdminRoutesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(probedPaths).toEqual(['GET /admin/1', 'POST /api/admin/audit']);
    expect(result.evidence).toContain('GET /admin/1 -> HTTP 200');
    expect(result.evidence).toContain('POST /api/admin/audit -> HTTP 201');
    expect(result.evidence).not.toContain('/admin/login');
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
        expect(JSON.stringify(results)).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');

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
