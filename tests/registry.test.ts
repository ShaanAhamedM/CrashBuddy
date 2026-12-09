import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckRegistry } from '../src/core/registry.js';
import { CageController } from '../src/harness/cage-controller.js';
import type { CheckContext, CheckPlugin } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const sampleContext: CheckContext = {
  targetPath: '/tmp/example-nextjs-app',
  localUrl: 'http://localhost:3000',
  discoveredRoutes: ['/', '/api/health'],
  discovery: createEmptyDiscovery('/tmp/example-nextjs-app'),
};

describe('CheckRegistry', () => {
  it('registers and executes a passing check plugin', async () => {
    const registry = new CheckRegistry();

    const passingPlugin: CheckPlugin = {
      id: 'config/sample-pass',
      name: 'Sample Passing Check',
      category: 'config',
      requiresServer: false,
      async run(ctx) {
        return {
          id: 'config/sample-pass',
          passed: true,
          severity: 'info',
          summary: 'Configuration looks healthy.',
          evidence: `Checked ${ctx.discoveredRoutes.length} discovered routes at ${ctx.targetPath}.`,
          affectedTarget: ctx.targetPath,
          durationMs: 4,
        };
      },
    };

    registry.register(passingPlugin);
    expect(registry.getPlugins()).toHaveLength(1);

    const results = await registry.runAll(sampleContext);
    expect(results).toHaveLength(1);

    const firstResult = results[0];
    expect(firstResult).toBeDefined();
    expect(firstResult?.id).toBe('config/sample-pass');
    expect(firstResult?.passed).toBe(true);
    expect(firstResult?.severity).toBe('info');
    expect(firstResult?.evidence).toContain('Checked 2 discovered routes');
  });

  it('isolates an unexpected error thrown by a check without crashing subsequent checks', async () => {
    const registry = new CheckRegistry();

    const crashingPlugin: CheckPlugin = {
      id: 'chaos/exploding-check',
      name: 'Exploding Check',
      category: 'chaos',
      requiresServer: false,
      async run() {
        throw new Error('Simulated unexpected AST parser crash');
      },
    };

    const trailingPassingPlugin: CheckPlugin = {
      id: 'auth/trailing-pass',
      name: 'Trailing Auth Check',
      category: 'auth',
      requiresServer: false,
      async run() {
        return {
          id: 'auth/trailing-pass',
          passed: true,
          severity: 'low',
          summary: 'Auth check completed after prior plugin crash.',
          evidence: 'Session middleware verified.',
          durationMs: 2,
        };
      },
    };

    registry.register(crashingPlugin);
    registry.register(trailingPassingPlugin);

    const results = await registry.runAll(sampleContext);
    expect(results).toHaveLength(2);

    const crashedResult = results[0];
    expect(crashedResult).toBeDefined();
    expect(crashedResult?.id).toBe('chaos/exploding-check');
    expect(crashedResult?.passed).toBe(false);
    expect(crashedResult?.severity).toBe('critical');
    expect(crashedResult?.summary).toContain('Exploding Check');
    expect(crashedResult?.evidence).toContain('Simulated unexpected AST parser crash');
    expect(crashedResult?.fixHint).toBeDefined();
    expect(crashedResult?.durationMs).toBeGreaterThanOrEqual(0);

    const secondResult = results[1];
    expect(secondResult).toBeDefined();
    expect(secondResult?.id).toBe('auth/trailing-pass');
    expect(secondResult?.passed).toBe(true);
  });

  it('treats a cancelled audit as cancellation, not as a crashed check', async () => {
    const registry = new CheckRegistry();
    const controller = new AbortController();
    let secondRan = false;

    registry.register({
      id: 'config/cancelled',
      name: 'Cancelled Check',
      category: 'config',
      requiresServer: false,
      async run() {
        controller.abort(new Error('audit cancelled by test'));
        throw new Error('probe failed because the socket was destroyed');
      },
    });
    registry.register({
      id: 'config/never-runs',
      name: 'Never Runs',
      category: 'config',
      requiresServer: false,
      async run() {
        secondRan = true;
        return {
          id: 'config/never-runs',
          passed: true,
          severity: 'info',
          summary: 'ok',
          evidence: 'ok',
          durationMs: 0,
        };
      },
    });

    await expect(
      registry.runAll({ ...sampleContext, signal: controller.signal }),
    ).rejects.toThrow('audit cancelled by test');
    expect(secondRan).toBe(false);
  });

  it('rejects duplicate check plugin IDs', () => {
    const registry = new CheckRegistry();

    const plugin: CheckPlugin = {
      id: 'observability/dup-id',
      name: 'Duplicate Check',
      category: 'observability',
      requiresServer: false,
      async run() {
        return {
          id: 'observability/dup-id',
          passed: true,
          severity: 'info',
          summary: 'OK',
          evidence: 'OK',
          durationMs: 1,
        };
      },
    };

    registry.register(plugin);
    expect(() => registry.register(plugin)).toThrowError(/Duplicate check plugin id/);
  });

  it('redacts secret-shaped keys, Authorization headers, URL tokens, and ctx.auth secrets in Cage reset stderr warnings', async () => {
    const tmpDir = await createTempDir('crashbuddy-registry-warn-');
    const cage = await CageController.create({ rootDir: tmpDir });
    const stderrChunks: string[] = [];
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });

    try {
      vi.spyOn(cage, 'getCurrentChaosMode').mockReturnValue('delay');
      const setChaosSpy = vi.spyOn(cage, 'setChaosMode');

      const registry = new CheckRegistry();
      registry.register({
        id: 'cage/reset-warning-test',
        name: 'Reset Warning Test',
        category: 'cage',
        requiresServer: false,
        async run() {
          return {
            id: 'cage/reset-warning-test',
            passed: true,
            severity: 'info',
            summary: 'ok',
            evidence: 'ok',
            durationMs: 1,
          };
        },
      });

      const fakeStripeKey = 'sk_live_FAKE_REGISTRY_SECRET_1234567890';
      const bearerToken = 'reg_bearer_secret_token_9911';
      const customHeaderToken = 'reg_custom_api_token_8822';
      const urlQuerySecret = 'reg_query_secret_7733';

      // 1. With ctx.auth in scope: redacts sk_live_*, Authorization header, custom ctx.auth header, and URL tokens.
      setChaosSpy.mockRejectedValueOnce(
        new Error(
          `reset failed with ${fakeStripeKey}, Authorization: Bearer ${bearerToken}, header=${customHeaderToken}, url=https://alice:pw_reg_55@127.0.0.1/?token=${urlQuerySecret}`,
        ),
      );
      await registry.runAll({
        ...sampleContext,
        cage,
        auth: {
          userA: {
            headers: {
              Authorization: `Bearer ${bearerToken}`,
              'X-Custom-Token': customHeaderToken,
            },
          },
        },
      });

      // 2. Without ctx.auth in scope: still redacts sk_live_*, inline Authorization header, and URL tokens.
      setChaosSpy.mockRejectedValueOnce(
        new Error(
          `no-auth reset failed with ${fakeStripeKey} and Authorization: Bearer ${bearerToken}`,
        ),
      );
      await registry.runAll({
        ...sampleContext,
        cage,
      });

      // 3. Normal non-secret error text remains intact.
      setChaosSpy.mockRejectedValueOnce(new Error('EPERM: control.json locked'));
      await registry.runAll({
        ...sampleContext,
        cage,
      });

      const combined = stderrChunks.join('');
      expect(combined).not.toContain(fakeStripeKey);
      expect(combined).not.toContain(bearerToken);
      expect(combined).not.toContain(customHeaderToken);
      expect(combined).not.toContain(urlQuerySecret);
      expect(combined).not.toContain('pw_reg_55');

      expect(combined).toContain('Warning: failed resetting Cage chaos mode after "cage/reset-warning-test":');
      expect(combined).toContain('sk_live_***90');
      expect(combined).toContain('Authorization: [REDACTED]');
      expect(combined).toContain('token=[REDACTED]');
      expect(combined).toContain(
        'Warning: failed resetting Cage chaos mode after "cage/reset-warning-test": EPERM: control.json locked\n',
      );
    } finally {
      stderrSpy.mockRestore();
      vi.restoreAllMocks();
      await cage.cleanup();
    }
  });
});

afterEach(async () => {
  await cleanupTempDirs();
});
