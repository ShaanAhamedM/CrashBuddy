import { describe, expect, it } from 'vitest';
import { CheckRegistry } from '../src/core/registry.js';
import type { CheckContext, CheckPlugin } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';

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
});
