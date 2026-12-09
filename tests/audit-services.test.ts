import { afterEach, describe, expect, it } from 'vitest';
import { runAudit } from '../src/core/audit-runner.js';
import type { RestartOutcome } from '../src/harness/project-server.js';
import type { ServiceHarness } from '../src/services/service-harness.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

/** An app that calls its outside service when asked for /pay, and can report where that is. */
const SHOP_SERVER = `
  const http = require('http');
  http.createServer(async (req, res) => {
    if (req.url === '/where') { res.end(process.env.PAYMENTS_URL || 'unset'); return; }
    if (req.url === '/pay') {
      const answer = await fetch(process.env.PAYMENTS_URL + '/charge', { method: 'POST' });
      res.end('payments said: ' + await answer.text());
      return;
    }
    console.log('booted-page');
    res.end('shop');
  }).listen(process.env.PORT, '127.0.0.1');
`;

interface Seen {
  services?: ServiceHarness;
  paid?: string;
  paymentsAddress?: string;
  restart?: RestartOutcome;
  afterRestart?: string;
  hadRestart?: boolean;
}

function recorder(seen: Seen, options: { restart?: boolean } = {}): CheckPlugin {
  return {
    id: 'runtime/recorder',
    name: 'Recorder',
    category: 'chaos',
    requiresServer: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      if (ctx.services !== undefined) {
        seen.services = ctx.services;
      }
      seen.hadRestart = ctx.restartApp !== undefined;
      if (ctx.localUrl !== undefined) {
        seen.paymentsAddress = await (await fetch(`${ctx.localUrl}/where`)).text();
        seen.paid = await (await fetch(`${ctx.localUrl}/pay`)).text();
        if (options.restart === true && ctx.restartApp !== undefined) {
          seen.restart = await ctx.restartApp();
          seen.afterRestart = await (await fetch(`${ctx.localUrl}/pay`)).text();
        }
      }
      return {
        id: 'runtime/recorder',
        passed: true,
        severity: 'info',
        summary: 'ok',
        evidence: '',
        durationMs: 1,
      };
    },
  };
}

async function runShop(
  config: unknown,
  seen: Seen,
  options: { restart?: boolean } = {},
): Promise<{ warnings: string[]; cleanupFailed: boolean }> {
  const dir = await createTempDir();
  await writeFixtureFiles(dir, {
    'server.js': SHOP_SERVER,
    'crashbuddy.json': JSON.stringify(config),
  });
  const warnings: string[] = [];
  const audit = await runAudit({
    targetDir: dir,
    browser: false,
    plugins: [recorder(seen, options)],
    onWarn: (message) => warnings.push(message),
  });
  return { warnings, cleanupFailed: audit.cleanupFailed };
}

describe('runAudit with stand-in services', () => {
  it('gives the app the fake service address, so its calls never leave this machine', async () => {
    const seen: Seen = {};
    const { warnings, cleanupFailed } = await runShop(
      {
        start: 'node server.js',
        services: [{ name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL' }],
      },
      seen,
    );
    expect(warnings).toEqual([]);
    expect(cleanupFailed).toBe(false);
    expect(seen.paymentsAddress).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(seen.paid).toBe('payments said: {"ok":true}');
    expect(seen.services?.services.map((service) => service.name)).toEqual(['payments']);
  });

  it('uses the reply the project asked for', async () => {
    const seen: Seen = {};
    await runShop(
      {
        start: 'node server.js',
        services: [
          { name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL', reply: { status: 'paid' } },
        ],
      },
      seen,
    );
    expect(seen.paid).toBe('payments said: {"status":"paid"}');
  });

  it('stops the services when the audit ends', async () => {
    const seen: Seen = {};
    await runShop(
      {
        start: 'node server.js',
        services: [{ name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL' }],
      },
      seen,
    );
    await expect(fetch(`${seen.paymentsAddress ?? ''}/charge`)).rejects.toThrow();
  });

  it('warns and carries on when a service cannot be set up', async () => {
    const seen: Seen = {};
    const { warnings } = await runShop(
      {
        start: 'node server.js',
        services: [
          { name: 'database', kind: 'proxy', env: 'DATABASE_URL' },
          { name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL' },
        ],
      },
      seen,
    );
    expect(warnings.join('\n')).toContain('"database" was left out');
    expect(seen.paid).toBe('payments said: {"ok":true}');
    expect(seen.services?.services.map((service) => service.name)).toEqual(['payments']);
  });

  it('adds nothing to the check context when no services are listed', async () => {
    const seen: Seen = {};
    await runShop({ start: 'node server.js' }, seen);
    expect(seen.services).toBeUndefined();
    expect(seen.paymentsAddress).toBe('unset');
  });

  it('lets a check restart the app it started', async () => {
    const seen: Seen = {};
    await runShop(
      {
        start: 'node server.js',
        services: [{ name: 'payments', kind: 'fake-api', env: 'PAYMENTS_URL' }],
      },
      seen,
      { restart: true },
    );
    expect(seen.hadRestart).toBe(true);
    expect(seen.restart?.ok).toBe(true);
    // After the restart the app still talks to the same fake service.
    expect(seen.afterRestart).toBe('payments said: {"ok":true}');
  });
});
