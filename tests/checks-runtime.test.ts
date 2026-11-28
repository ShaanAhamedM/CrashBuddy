import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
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
import { createEmptyDiscovery } from '../src/types/discovery.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');

function findResult(results: readonly CheckResult[], id: string): CheckResult {
  const match = results.find((result) => result.id === id);
  expect(match, `Expected check result for ${id}`).toBeDefined();
  if (match === undefined) {
    throw new Error(`Missing check result for ${id}`);
  }
  return match;
}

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

describe('Step 4A checks integration against test-fixtures/victim-app', () => {
  it(
    'detects planted Bugs 1, 3, 4, 7, 9, 10, and 11 with concrete proof',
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

        // Bug 9: Fail-Open Proxy Bypass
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
