import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isRenderedPageBlank } from '../src/checks/browser/blank-page.js';
import { clientBundleLeaksCheck } from '../src/checks/browser/client-bundle-leaks.js';
import { clientStateTortureCheck } from '../src/checks/browser/client-state-torture.js';
import { isHydrationMismatchMessage } from '../src/checks/browser/hydration-detector.js';
import { interactiveUiChaosCheck } from '../src/checks/browser/interactive-ui-chaos.js';
import {
  createBrowserSession,
  selectPublicPageRoutes,
  type BrowserSession,
} from '../src/checks/browser/launcher.js';
import { mobileAndNetworkChaosCheck } from '../src/checks/browser/mobile-and-network-chaos.js';
import { pageHealthAndHydrationCheck } from '../src/checks/browser/page-health-and-hydration.js';
import {
  redactSecret,
  redactSecretsInText,
  scanTextForSecrets,
} from '../src/checks/browser/secret-scanner.js';
import { DEFAULT_CHECK_PLUGINS, registerDefaultChecks } from '../src/checks/index.js';
import { CheckRegistry } from '../src/core/registry.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { startNextJsServer, type NextJsServerHandle } from '../src/harness/nextjs-server.js';
import { getActiveManagedProcessCount } from '../src/harness/process-tree.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');
const activeSessions: BrowserSession[] = [];

function makeMockDiscovery(
  routes: readonly string[],
  apiRoutes: DiscoveredProject['apiRoutes'] = [],
): DiscoveredProject {
  const base = createEmptyDiscovery('/tmp/mock-browser-app');
  return {
    ...base,
    isNextJs: true,
    pageRoutes: routes.map((urlPath) => ({
      urlPath,
      filePath: `src/app${urlPath === '/' ? '' : urlPath}/page.tsx`,
      router: 'app',
      isDynamic: false,
    })),
    apiRoutes,
  };
}

function makeBrowserCtx(
  routes: readonly string[],
  localUrl?: string,
  options?: {
    readonly skipBrowser?: boolean;
    readonly browserSession?: BrowserSession;
    readonly apiRoutes?: DiscoveredProject['apiRoutes'];
  },
): CheckContext {
  return {
    targetPath: '/tmp/mock-browser-app',
    ...(localUrl !== undefined ? { localUrl } : {}),
    ...(options?.skipBrowser !== undefined ? { skipBrowser: options.skipBrowser } : {}),
    ...(options?.browserSession !== undefined ? { browserSession: options.browserSession } : {}),
    discoveredRoutes: routes,
    discovery: makeMockDiscovery(routes, options?.apiRoutes),
  };
}

function makeJwtWithRole(role: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role, iss: 'supabase' })).toString('base64url');
  return `${header}.${payload}.signaturetokenvalue123456`;
}

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const match = results.find((item) => item.id === id);
  if (match === undefined) {
    throw new Error(`Missing check result for "${id}".`);
  }
  return match;
}

afterEach(async () => {
  while (activeSessions.length > 0) {
    const session = activeSessions.pop();
    if (session !== undefined) {
      await session.close();
    }
  }
  await cleanupMockServers();
});

describe('Step 4C helpers: hydration detection, secret redaction, and route selection', () => {
  it('detects React 19 dev/minified hydration mismatch messages including #418/#419/#421/#422/#423/#425', () => {
    expect(
      isHydrationMismatchMessage(
        "A tree hydrated but some attributes of the server rendered HTML didn't match the client properties.",
      ),
    ).toBe(true);
    expect(isHydrationMismatchMessage('Hydration failed because the server rendered HTML did not match')).toBe(
      true,
    );
    expect(isHydrationMismatchMessage('Text content does not match server-rendered HTML.')).toBe(true);
    expect(
      isHydrationMismatchMessage('Error: Minified React error #418; visit https://react.dev/errors/418'),
    ).toBe(true);
    expect(isHydrationMismatchMessage('Minified React error #419')).toBe(true);
    expect(isHydrationMismatchMessage('Minified React error #421')).toBe(true);
    expect(isHydrationMismatchMessage('Minified React error #422')).toBe(true);
    expect(isHydrationMismatchMessage('Minified React error #423')).toBe(true);
    expect(isHydrationMismatchMessage('Minified React error #425')).toBe(true);
    expect(isHydrationMismatchMessage('See react.dev/errors/425?invariant=foo')).toBe(true);

    expect(isHydrationMismatchMessage('Minified React error #999')).toBe(false);
    expect(isHydrationMismatchMessage('TypeError: Cannot read properties of undefined')).toBe(false);
  });

  it('redacts secret signatures thoroughly, scrubs secrets embedded in sources, and avoids JS code false positives', () => {
    expect(redactSecret('sk_live_FAKE_CRASHBUDDY_KEY_12345')).toBe('sk_live_***45');
    expect(redactSecret('sk_live_1234567')).toBe('sk_live_***');
    expect(redactSecret('supabase_service_role_FAKE_CRASHBUDDY_KEY_67890')).toBe(
      'supabase_service_role_***90',
    );
    expect(redactSecret('-----BEGIN ENCRYPTED PRIVATE KEY-----\nabc')).toBe(
      '-----BEGIN PRIVATE KEY-----***[REDACTED]',
    );
    expect(redactSecretsInText('localStorage[sk_live_LEAKED_KEY_NAME_9999] on /')).toBe(
      'localStorage[sk_live_***99] on /',
    );

    const stripeRaw = 'sk_live_TEST_SECRET_VALUE_9876';
    const awsRaw = 'AKIAJ4Q7W2XB6N9TRM3D';
    const githubRaw = 'ghp_abcdefghijklmnopqrstuvwxyz9876';
    const aiRaw = 'sk-ant-api03-secretvalue12345';
    const sbSecretRaw = 'sb_secret_AbCdEfGhIjKlMnOpQrStUv';
    const serviceRoleJwt = makeJwtWithRole('service_role');
    const anonJwt = makeJwtWithRole('anon');

    const bundleSample = [
      `window.__CFG = {`,
      `  s: "${stripeRaw}",`,
      `  a: "${awsRaw}",`,
      `  g: "${githubRaw}",`,
      `  k: "${aiRaw}",`,
      `  sb: "${sbSecretRaw}",`,
      `  j: "${serviceRoleJwt}",`,
      `  anon: "${anonJwt}",`,
      `};`,
      `-----BEGIN ENCRYPTED PRIVATE KEY-----`,
    ].join('\n');

    const findings = scanTextForSecrets(
      bundleSample,
      `localStorage[${stripeRaw}] on /`,
    );
    expect(findings.length).toBeGreaterThanOrEqual(7);

    const serialized = JSON.stringify(findings);
    expect(serialized).toContain('sk_live_***76');
    expect(serialized).toContain('AKIA***3D');
    expect(serialized).toContain('ghp_***76');
    expect(serialized).not.toContain('TEST_SECRET_VALUE');
    expect(serialized).not.toContain('J4Q7W2XB6N9TRM');
    expect(serialized).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(serialized).not.toContain('secretvalue12345');
    expect(serialized).not.toContain('AbCdEfGhIjKlMnOpQrSt');
    expect(serialized).not.toContain(serviceRoleJwt);

    // Normal JS code, placeholders, non-service-role JWTs, and broken JWTs must produce zero false positives.
    const benignJs = [
      `const anon = "${anonJwt}";`,
      `const broken = "eyJhbGciOiJIUzI1NiJ9.eyJub3RfanNvbl9hdF9hbGw.signature123456";`,
      `const SERVICE_ROLE_KEY = getServiceRoleErrorMessage;`,
      `const envRef = import.meta.env.SUPABASE_SERVICE_ROLE_KEY;`,
      `const docs = { SUPABASE_SERVICE_ROLE_KEY: "configure_in_dashboard_settings" };`,
    ].join('\n');
    expect(scanTextForSecrets(benignJs, '/chunk.js')).toHaveLength(0);
  });

  it('ignores vendor example keys and placeholders, and detects webhook, Slack and database credential leaks', () => {
    // Placeholders and test-mode keys: zero findings.
    const placeholders = [
      'const aws = "AKIAIOSFODNN7EXAMPLE";',
      // Built at runtime so no literal in this file looks like a real key to GitHub push protection.
      `const stripeDocs = "${['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dc'].join('_')}";`,
      'const fill = "sk_live_xxxxxxxxxxxxxxxxxxxx";',
      'const yours = "sk_live_YOUR_KEY_GOES_HERE_123";',
      'const repeated = "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";',
      'const db1 = "postgres://user:password@db.example.com:5432/app";',
      'const db2 = "postgres://postgres:postgres1@localhost:5432/app";',
      'const db3 = "mongodb+srv://user:${DB_PASSWORD}@cluster0.mongodb.net/app";',
      'const db4 = "postgres://user:short@db.internal:5432/app";',
    ].join('\n');
    expect(scanTextForSecrets(placeholders, '/chunk.js')).toEqual([]);

    // Real-looking leaks of the newly supported types.
    const whsec = 'whsec_9fT3kQ7mZx2LpV8dNc4RyB6A';
    const slack = ['xox' + 'b', '2401923841', '5530194822', 'Lm9QzTxk7WpYc3VbN8Rj'].join('-');
    const dbUrl = 'postgresql://app_user:Zq8-LmX2vTpR9wKc@db.prod-cluster.internal:5432/orders';
    const leaks = scanTextForSecrets(
      [`const w = "${whsec}";`, `const s = "${slack}";`, `const d = "${dbUrl}";`].join('\n'),
      '/chunk.js',
    );
    expect(leaks.map((finding) => finding.kind).sort()).toEqual([
      'Database URL with Credentials',
      'Slack Token',
      'Stripe Webhook Signing Secret',
    ]);
    const serializedLeaks = JSON.stringify(leaks);
    expect(serializedLeaks).toContain('whsec_***');
    expect(serializedLeaks).toContain('postgresql://***[REDACTED]');
    for (const raw of ['9fT3kQ7mZx2LpV8dNc4RyB6A', '2401923841', 'Zq8-LmX2vTpR9wKc', 'app_user', 'db.prod-cluster']) {
      expect(serializedLeaks).not.toContain(raw);
    }
  });

  it('detects PGP private key block headers, which end in "BLOCK-----"', () => {
    const findings = scanTextForSecrets('-----BEGIN PGP PRIVATE KEY BLOCK-----\nabc', '/chunk.js');
    expect(findings.map((finding) => finding.kind)).toContain('Private Key PEM Block');
  });

  it('excludes nested admin routes and sorts routes deterministically in ordinal order', () => {
    const ctx = makeBrowserCtx(['/z', '/A', '/dashboard/admin', '/admin-panel', '/']);
    expect(selectPublicPageRoutes(ctx)).toEqual(['/', '/A', '/z']);
  });
});

describe('shared page-error attribution', () => {
  it('reports one uncaught error once and notes it in later browser checks', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1" /></head><body><p>Hello</p><button id="b">Like</button><script>setTimeout(function () { throw new Error("shared-bug-4242"); }, 0);</script></body></html>',
        );
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const session = createBrowserSession();
    activeSessions.push(session);
    const ctx = makeBrowserCtx(['/'], url, { browserSession: session });

    const healthRes = await pageHealthAndHydrationCheck.run(ctx);
    expect(healthRes.passed).toBe(false);
    expect(healthRes.evidence).toContain('shared-bug-4242');

    const uiRes = await interactiveUiChaosCheck.run(ctx);
    expect(uiRes.evidence ?? '').not.toContain('shared-bug-4242 ');
    expect(uiRes.passed).toBe(true);
    expect(uiRes.evidence).toContain('already reported by browser/page-health-and-hydration');

    const mobileRes = await mobileAndNetworkChaosCheck.run(ctx);
    expect(mobileRes.passed).toBe(true);
    expect(mobileRes.evidence).toContain('already reported by browser/page-health-and-hydration');
  }, 90_000);
});

describe('blank screen judgement', () => {
  it('treats an empty page as blank but not image-only, canvas-only, svg-only or iframe-only pages', async () => {
    const session = createBrowserSession();
    activeSessions.push(session);

    const pages: ReadonlyArray<readonly [string, string, boolean]> = [
      ['empty', '<!doctype html><html><body></body></html>', true],
      [
        'image-only',
        '<!doctype html><html><body><img width="200" height="100" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" /></body></html>',
        false,
      ],
      ['canvas-only', '<!doctype html><html><body><canvas width="200" height="100"></canvas></body></html>', false],
      [
        'svg-only',
        '<!doctype html><html><body><svg width="100" height="100"><rect width="100" height="100" /></svg></body></html>',
        false,
      ],
      [
        'iframe-only',
        '<!doctype html><html><body><iframe width="300" height="150" srcdoc="<p>inner</p>"></iframe></body></html>',
        false,
      ],
    ];

    for (const [name, html, expectedBlank] of pages) {
      const blank = await session.withPage(async (page) => {
        await page.setContent(html);
        return isRenderedPageBlank(page);
      });
      expect(blank, name).toBe(expectedBlank);
    }
  }, 60_000);
});

describe('Step 4C skipping behavior (--no-browser and --no-server)', () => {
  it('skips all 5 browser checks cleanly when skipBrowser is true', async () => {
    const ctx = makeBrowserCtx(['/'], 'http://127.0.0.1:3000', { skipBrowser: true });
    const results = await Promise.all([
      pageHealthAndHydrationCheck.run(ctx),
      clientBundleLeaksCheck.run(ctx),
      interactiveUiChaosCheck.run(ctx),
      mobileAndNetworkChaosCheck.run(ctx),
      clientStateTortureCheck.run(ctx),
    ]);

    for (const res of results) {
      expect(res.passed).toBe(true);
      expect(res.skipped).toBe(true);
      expect(res.severity).toBe('info');
    }
  });

  it('skips all 5 browser checks cleanly when localUrl is missing (--no-server)', async () => {
    const ctx = makeBrowserCtx(['/'], undefined);
    const results = await Promise.all([
      pageHealthAndHydrationCheck.run(ctx),
      clientBundleLeaksCheck.run(ctx),
      interactiveUiChaosCheck.run(ctx),
      mobileAndNetworkChaosCheck.run(ctx),
      clientStateTortureCheck.run(ctx),
    ]);

    for (const res of results) {
      expect(res.passed).toBe(true);
      expect(res.skipped).toBe(true);
      expect(res.severity).toBe('info');
    }
  });
});

describe('Step 4C mock server chaos, regression, and browser isolation tests', () => {
  it(
    'cleans up browser session shutdown hooks on error and after close without leaking contexts',
    async () => {
      const baselineHooks = getActiveManagedProcessCount();
      const session = createBrowserSession();
      activeSessions.push(session);

      await expect(
        session.withPage(async () => {
          expect(getActiveManagedProcessCount()).toBe(baselineHooks + 1);
          throw new Error('simulated check crash');
        }),
      ).rejects.toThrowError('simulated check crash');

      await session.close();
      expect(getActiveManagedProcessCount()).toBe(baselineHooks);
      await expect(session.withPage(async () => 'nope')).rejects.toThrowError(/already been closed/);
    },
    30_000,
  );

  it(
    'auto-dismisses dialogs and popups, avoids stale-locator destructive clicks, never leaks postData, handles SSE and lazy images, and catches 503 blank screens',
    async () => {
      let destructiveHitCount = 0;
      let swappedDestructiveHitCount = 0;
      let duplicateSubmitCount = 0;

      const { url } = await startMockServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (reqUrl.pathname === '/_next/static/chunks/main.js') {
          res.writeHead(200, { 'content-type': 'application/javascript' });
          res.end('console.log("sk_live_MOCK_BUNDLE_SECRET_4321");');
          return;
        }
        if (reqUrl.pathname === '/events') {
          // Open SSE stream that never ends: checks must NOT hang waiting on res.body() or networkidle!
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.write('data: ping\n\n');
          return;
        }
        if (reqUrl.pathname === '/missing.png') {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        if (reqUrl.pathname === '/api/danger' && req.method === 'POST') {
          destructiveHitCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"deleted":true}');
          return;
        }
        if (reqUrl.pathname === '/api/swapped-danger' && req.method === 'POST') {
          swappedDestructiveHitCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"wiped":true}');
          return;
        }
        if (reqUrl.pathname === '/api/submit' && req.method === 'POST') {
          duplicateSubmitCount += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"ok":true}');
          return;
        }
        if (reqUrl.pathname === '/graphql') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"items":["a","b"]}');
          return;
        }
        if (reqUrl.pathname === '/popup') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<!doctype html><html><body><script>window.alert("popup trap");</script></body></html>');
          return;
        }
        if (reqUrl.pathname === '/clean-mobile') {
          // Clipped off-screen mobile drawer + deferred off-screen lazy image far below the fold.
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<!doctype html>
<html style="overflow-x: hidden">
  <head><meta name="viewport" content="width=device-width, initial-scale=1" /></head>
  <body style="margin: 0; overflow-x: hidden">
    <div style="position: relative; width: 100%">
      <div style="position: absolute; left: 100%; width: 320px">Hidden Mobile Drawer</div>
    </div>
    <p>Clean responsive page</p>
    <div style="height: 20000px">Spacer</div>
    <img loading="lazy" src="/far-below-never-fetched.png" width="100" height="100" alt="lazy" />
  </body>
</html>`);
          return;
        }
        if (reqUrl.pathname === '/') {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end(`<!doctype html>
<html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <script src="/_next/static/chunks/main.js"></script>
  </head>
  <body>
    <div style="width: 900px">Wide Overflow Block</div>
    <img src="/missing.png" alt="broken" />
    <button id="swap-btn" onclick="
      this.textContent = 'Delete Everything';
      this.onclick = () => fetch('/api/swapped-danger', { method: 'POST' });
      window.open('/popup', '_blank');
    ">Safe Toggle</button>
    <button id="submit-btn" onclick="fetch('/api/submit', { method: 'POST', body: 'secret_form_password_999' })">Submit \u001b[31mOrder</button>
    <button id="icon-delete" title="Delete Item" onclick="fetch('/api/danger', { method: 'POST' })"></button>
    <button id="delete-btn" onclick="fetch('/api/danger', { method: 'POST' })">Delete Account</button>
    <script>
      window.alert('blocking dialog popup');
      localStorage.setItem('sk_live_KEYNAME_LEAK_7777', 'ghp_abcdefghijklmnopqrstuvwxyz9876');
      new EventSource('/events');
      console.error("A tree hydrated but some attributes of the server rendered HTML didn't match the client properties.");
      fetch('/graphql').then((r) => r.json()).then((d) => {
        window.__itemsCount = d.items.map((x) => x.toUpperCase()).length;
      });
    </script>
  </body>
</html>`);
          return;
        }

        res.writeHead(404);
        res.end('Not Found');
      });

      const session = createBrowserSession();
      activeSessions.push(session);
      const ctx = makeBrowserCtx(['/', '/clean-mobile'], url, {
        browserSession: session,
        apiRoutes: [
          {
            urlPath: '/graphql',
            filePath: 'src/app/graphql/route.ts',
            router: 'app',
            methods: ['GET'],
          },
        ],
      });

      const healthRes = await pageHealthAndHydrationCheck.run(ctx);
      expect(healthRes.passed).toBe(false);
      expect(healthRes.severity).toBe('high');
      expect(healthRes.evidence).toContain('hydration mismatch');
      expect(healthRes.evidence).toContain('/missing.png');
      // Deferred far-below-fold lazy image on /clean-mobile must NOT false-positive.
      expect(healthRes.evidence).not.toContain('/far-below-never-fetched.png');

      const uiRes = await interactiveUiChaosCheck.run(ctx);
      expect(uiRes.passed).toBe(false);
      expect(uiRes.severity).toBe('medium');
      expect(uiRes.evidence).toContain('POST /api/submit');
      expect(uiRes.evidence).not.toContain('secret_form_password_999');
      expect(uiRes.evidence).not.toContain('\u001b');
      expect(destructiveHitCount).toBe(0);
      expect(swappedDestructiveHitCount).toBe(0);
      expect(duplicateSubmitCount).toBeGreaterThanOrEqual(2);

      const leaksRes = await clientBundleLeaksCheck.run(ctx);
      expect(leaksRes.passed).toBe(false);
      expect(leaksRes.severity).toBe('critical');
      expect(leaksRes.evidence).toContain('sk_live_***21');
      expect(leaksRes.evidence).toContain('ghp_***76');
      expect(JSON.stringify(leaksRes)).not.toContain('MOCK_BUNDLE_SECRET_4321');
      expect(JSON.stringify(leaksRes)).not.toContain('KEYNAME_LEAK_7777');
      expect(JSON.stringify(leaksRes)).not.toContain('abcdefghijklmnopqrstuvwxyz9876');

      const mobileRes = await mobileAndNetworkChaosCheck.run(ctx);
      expect(mobileRes.passed).toBe(false);
      expect(mobileRes.severity).toBe('high');
      expect(mobileRes.evidence).toContain('horizontal layout overflow');
      expect(mobileRes.evidence).not.toContain('/clean-mobile [mobile 390x844]: horizontal layout overflow');
      // Non-/api discovered endpoint (/graphql) must still be hit by API 503 chaos!
      expect(mobileRes.evidence).toContain('API 503 chaos');
    },
    45_000,
  );
});

describe('Step 4C browser checks integration against test-fixtures/victim-app', () => {
  it(
    'catches victim-app Bug 12 (/shop) and Bug 10 client bundle secret leaks with full secret redaction',
    async () => {
      let server: NextJsServerHandle | undefined;
      let browserSession: BrowserSession | undefined;

      try {
        const discovery = await discoverNextJsProject(VICTIM_APP_DIR);
        server = await startNextJsServer({ rootDir: VICTIM_APP_DIR });
        browserSession = createBrowserSession();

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
          browserSession,
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);
        const results = await registry.runAll(ctx);

        // The file-based rule checks only apply when discovery lists the project files, which the
        // Next.js-only discovery used here does not. Every check that applies must have run.
        expect(results).toHaveLength(
          DEFAULT_CHECK_PLUGINS.filter((plugin) => plugin.appliesTo?.(ctx) !== false).length,
        );

        // Bug 12A: /shop hydration mismatch + broken /does-not-exist.png + console.error
        const pageHealth = findResult(results, 'browser/page-health-and-hydration');
        expect(pageHealth.passed).toBe(false);
        expect(pageHealth.severity).toBe('high');
        expect(pageHealth.evidence).toContain('/shop');
        expect(pageHealth.evidence).toContain('/does-not-exist.png');

        // Bug 12B: /shop "Buy Now" triggers 500 on /api/broken-checkout
        const uiChaos = findResult(results, 'browser/interactive-ui-chaos');
        expect(uiChaos.passed).toBe(false);
        expect(uiChaos.severity).toBe('high');
        expect(uiChaos.evidence).toContain('/shop');
        expect(uiChaos.evidence).toContain('/api/broken-checkout');

        // Bug 10: Redacted Stripe & Supabase keys detected in live client bundle
        const bundleLeaks = findResult(results, 'browser/client-bundle-leaks');
        expect(bundleLeaks.passed).toBe(false);
        expect(bundleLeaks.severity).toBe('critical');
        expect(bundleLeaks.evidence).toContain('sk_live_***45');
        expect(bundleLeaks.evidence).toContain('supabase_service_role_***90');

        const serializedAll = JSON.stringify(results);
        expect(serializedAll).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');
        expect(serializedAll).not.toContain('supabase_service_role_FAKE_CRASHBUDDY_KEY_67890');

        // Mobile & API 503 resilience check executes cleanly without hanging or leaking errors
        const mobileChaos = findResult(results, 'browser/mobile-and-network-chaos');
        expect(mobileChaos.skipped).not.toBe(true);

        // Ensure victim-app server remains responsive after full chaos + browser run
        const resetRes = await fetch(`${server.url}/api/reset`, { method: 'POST' });
        expect(resetRes.status).toBe(200);
      } finally {
        if (browserSession !== undefined) {
          await browserSession.close();
        }
        if (server !== undefined) {
          await server.stop();
        }
      }
    },
    120_000,
  );
});
