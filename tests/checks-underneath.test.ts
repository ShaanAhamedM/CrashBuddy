import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { restartRecoveryCheck } from '../src/checks/underneath/restart-recovery.js';
import {
  dependencyDownCheck,
  dependencySlowCheck,
  outsideServiceBadAnswersCheck,
  outsideServiceErrorsCheck,
  outsideServiceSlowCheck,
  recoveryCheck,
} from '../src/checks/underneath/service-faults.js';
import type { FaultTimings } from '../src/checks/underneath/timings.js';
import type { RestartOutcome } from '../src/harness/project-server.js';
import type { ServiceConfig } from '../src/services/service-config.js';
import { startServices, type ServiceHarness } from '../src/services/service-harness.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { startShop, type ShopHandle, type ShopMode } from './helpers/underneath-shop.js';

// Breaking things and waiting for the app to notice takes a few seconds per scenario.
vi.setConfig({ testTimeout: 60_000 });

const TEST_TIMINGS: FaultTimings = {
  baselineTimeoutMs: 3_000,
  faultTimeoutMs: 1_500,
  recoveryWaitMs: 1_000,
  slowWaitThresholdMs: 500,
};
const SLOW_DELAY_MS = 600;

const PAYMENTS: ServiceConfig = { kind: 'fake-api', name: 'payments', env: 'PAYMENTS_URL' };
const DATABASE: ServiceConfig = { kind: 'proxy', name: 'database', env: 'DATABASE_URL' };

const SERVICE_CHECKS: readonly CheckPlugin[] = [
  outsideServiceErrorsCheck,
  outsideServiceBadAnswersCheck,
  outsideServiceSlowCheck,
  dependencyDownCheck,
  dependencySlowCheck,
  recoveryCheck,
];

interface Rig {
  readonly shop: ShopHandle;
  readonly harness: ServiceHarness;
  readonly ctx: CheckContext;
  readonly restarts: () => number;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

/** A stand-in "database" that repeats whatever it is sent. */
async function startEchoDatabase(): Promise<number> {
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      // A dropped test connection is expected here.
    });
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        for (const socket of sockets) {
          socket.destroy();
        }
      }),
  );
  return (server.address() as AddressInfo).port;
}

async function buildRig(options: {
  mode: ShopMode;
  services: readonly ServiceConfig[];
  withDatabase?: boolean;
  restartable?: boolean;
  routes?: readonly string[];
}): Promise<Rig> {
  const appEnv: Record<string, string> = {};
  if (options.withDatabase === true) {
    appEnv['DATABASE_URL'] =
      `postgres://app:pw@localhost:${String(await startEchoDatabase())}/shop`;
  }
  const harness = await startServices(options.services, appEnv, { slowDelayMs: SLOW_DELAY_MS });
  cleanups.push(() => harness.stop());
  const databaseAddress = harness.env['DATABASE_URL'];
  const shop = await startShop({
    mode: options.mode,
    paymentsUrl: harness.env['PAYMENTS_URL'] ?? '',
    ...(databaseAddress !== undefined
      ? { databasePort: Number(new URL(databaseAddress).port) }
      : {}),
  });
  cleanups.push(() => shop.stop());

  let restarts = 0;
  const restartApp = async (): Promise<RestartOutcome> => {
    restarts += 1;
    await shop.restart();
    return { ok: true, readyAfterMs: 120 };
  };
  const ctx: CheckContext = {
    targetPath: '/tmp/shop',
    localUrl: shop.url,
    discoveredRoutes: options.routes ?? ['/', '/pay', '/data'],
    discovery: createEmptyDiscovery('/tmp/shop'),
    services: harness,
    faultTimings: TEST_TIMINGS,
    ...(options.restartable !== false ? { restartApp } : {}),
  };
  return { shop, harness, ctx, restarts: () => restarts };
}

async function runChecks(
  ctx: CheckContext,
  plugins: readonly CheckPlugin[] = SERVICE_CHECKS,
): Promise<Record<string, CheckResult>> {
  const results: Record<string, CheckResult> = {};
  for (const plugin of plugins) {
    results[plugin.id] = await plugin.run(ctx);
  }
  return results;
}

function result(results: Record<string, CheckResult>, id: string): CheckResult {
  const found = results[id];
  if (found === undefined) {
    throw new Error(`no result for ${id}`);
  }
  return found;
}

describe('registration', () => {
  it('registers the seven checks last, so the restart does not disturb the others', () => {
    const ids = DEFAULT_CHECK_PLUGINS.map((plugin) => plugin.id);
    expect(ids.slice(-7)).toEqual([
      'underneath/outside-service-errors',
      'underneath/outside-service-bad-answers',
      'underneath/outside-service-slow',
      'underneath/dependency-down',
      'underneath/dependency-slow',
      'underneath/recovery',
      'underneath/restart-recovery',
    ]);
  });

  it('counts them under Reliability and describes each one', () => {
    for (const plugin of DEFAULT_CHECK_PLUGINS.filter((item) =>
      item.id.startsWith('underneath/'),
    )) {
      expect(getScoreAreaForCheckId(plugin.id)).toBe('reliability');
      expect(plugin.description?.length ?? 0).toBeGreaterThan(30);
      expect(plugin.requiresServer).toBe(true);
    }
  });
});

describe('a well-built app', () => {
  it('passes every outside service check and says what it saw', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);

    for (const id of [
      'underneath/outside-service-errors',
      'underneath/outside-service-bad-answers',
      'underneath/outside-service-slow',
      'underneath/recovery',
    ]) {
      expect(result(results, id).passed, id).toBe(true);
      expect(result(results, id).skipped, id).toBeUndefined();
    }
    const errors = result(results, 'underneath/outside-service-errors');
    expect(errors.summary).toContain('"payments"');
    expect(errors.summary).toContain('1 page');
    expect(errors.evidence).toContain('payments · error-500 · /pay: answered 503');
    // The home page never uses the service, so it is never blamed for it.
    expect(errors.evidence).not.toContain('· / :');
    expect(errors.evidence).not.toMatch(/ · \/: /);
    expect(rig.restarts()).toBe(0);
  });

  it('skips the database checks when no database is listed', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);
    for (const id of ['underneath/dependency-down', 'underneath/dependency-slow']) {
      expect(result(results, id).skipped).toBe(true);
      expect(result(results, id).summary).toContain('no "proxy" service');
    }
  });

  it('passes the database checks through the proxy', async () => {
    const rig = await buildRig({ mode: 'good', services: [DATABASE], withDatabase: true });
    const results = await runChecks(rig.ctx);
    expect(result(results, 'underneath/dependency-down').passed).toBe(true);
    expect(result(results, 'underneath/dependency-down').skipped).toBeUndefined();
    expect(result(results, 'underneath/dependency-slow').passed).toBe(true);
    expect(result(results, 'underneath/dependency-down').evidence).toContain(
      'database · down · /data: answered 503',
    );
    expect(result(results, 'underneath/recovery').passed).toBe(true);
    // Without any fake outside service, those checks have nothing to break.
    expect(result(results, 'underneath/outside-service-errors').skipped).toBe(true);
  });

  it('keeps the proxy and the fake service apart when both are listed', async () => {
    const rig = await buildRig({
      mode: 'good',
      services: [PAYMENTS, DATABASE],
      withDatabase: true,
    });
    const results = await runChecks(rig.ctx);
    expect(result(results, 'underneath/outside-service-errors').evidence).not.toContain('database');
    expect(result(results, 'underneath/dependency-down').evidence).not.toContain('payments');
    for (const check of SERVICE_CHECKS) {
      expect(result(results, check.id).passed, check.id).toBe(true);
    }
  });
});

describe('an app that crashes when something underneath fails', () => {
  it('is flagged as stopping, and the other faults still get tried because the app is restarted', async () => {
    const rig = await buildRig({ mode: 'crashy', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);

    const errors = result(results, 'underneath/outside-service-errors');
    expect(errors.passed).toBe(false);
    expect(errors.severity).toBe('high');
    expect(errors.summary).toContain('stopped answering');
    expect(errors.summary).toContain('"payments"');
    expect(errors.evidence).toContain('the app stopped answering and did not come back');
    expect(errors.fixHint).toContain('Catch the failure');

    // Later faults ran too, so this check has its own finding instead of being skipped.
    const badAnswers = result(results, 'underneath/outside-service-bad-answers');
    expect(badAnswers.passed).toBe(false);
    expect(badAnswers.skipped).toBeUndefined();
    expect(rig.restarts()).toBeGreaterThanOrEqual(5);
    // Dying is reported as dying, not also as "did not recover".
    expect(result(results, 'underneath/recovery').passed).toBe(true);
  });

  it('skips what it could not try, with the reason, when it cannot restart the app', async () => {
    const rig = await buildRig({ mode: 'crashy', services: [PAYMENTS], restartable: false });
    const results = await runChecks(rig.ctx);

    expect(result(results, 'underneath/outside-service-errors').passed).toBe(false);
    for (const id of [
      'underneath/outside-service-bad-answers',
      'underneath/outside-service-slow',
    ]) {
      const skippedResult = result(results, id);
      expect(skippedResult.skipped, id).toBe(true);
      expect(skippedResult.passed, id).toBe(true);
      expect(skippedResult.summary, id).toContain('could not be started again');
    }
  });

  it('is flagged when the database goes away', async () => {
    const rig = await buildRig({
      mode: 'crashy',
      services: [DATABASE],
      withDatabase: true,
      routes: ['/', '/data'],
    });
    const results = await runChecks(rig.ctx);
    const down = result(results, 'underneath/dependency-down');
    expect(down.passed).toBe(false);
    expect(down.severity).toBe('high');
    expect(down.summary).toContain('"database" went down');
  });
});

describe('an app that waits for ever on a silent service', () => {
  it('is flagged as hanging, and for waiting out a slow one', async () => {
    const rig = await buildRig({ mode: 'no-timeout', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);

    const slow = result(results, 'underneath/outside-service-slow');
    expect(slow.passed).toBe(false);
    expect(slow.severity).toBe('high');
    expect(slow.summary).toContain('hung');
    expect(slow.evidence).toContain('payments · hang · /pay: no answer after 1.5 s');
    expect(slow.evidence).toContain('payments · slow · /pay: answered 200');
    expect(slow.fixHint).toContain('timeout');
    expect(slow.affectedTarget).toBe('/pay');

    // It does handle plain errors and bad answers, so those checks pass.
    expect(result(results, 'underneath/outside-service-errors').passed).toBe(true);
    expect(result(results, 'underneath/outside-service-bad-answers').passed).toBe(true);
  });
});

describe('an app that shows the visitor its error trace', () => {
  it('is flagged as a leak, in the checks whose faults caused it', async () => {
    const rig = await buildRig({ mode: 'leaky', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);

    const errors = result(results, 'underneath/outside-service-errors');
    expect(errors.passed).toBe(false);
    expect(errors.severity).toBe('medium');
    expect(errors.summary).toContain('error trace');
    expect(errors.evidence).toContain('showed an error trace');
    expect(errors.fixHint).toContain('friendly message');
  });
});

describe('an app that never recovers', () => {
  it('passes the failure checks but fails the recovery check', async () => {
    const rig = await buildRig({ mode: 'sticky', services: [PAYMENTS] });
    const results = await runChecks(rig.ctx);

    expect(result(results, 'underneath/outside-service-errors').passed).toBe(true);
    const recovery = result(results, 'underneath/recovery');
    expect(recovery.passed).toBe(false);
    expect(recovery.severity).toBe('high');
    expect(recovery.summary).toContain('"/pay" kept failing after "payments" came back');
    expect(recovery.evidence).toContain('payments · error-500 · /pay: still failing 1 s');
    expect(recovery.affectedTarget).toBe('/pay');
  });
});

describe('when there is nothing to break', () => {
  it('skips every check, and says how to set it up, when no services are listed', async () => {
    const ctx: CheckContext = {
      targetPath: '/tmp/shop',
      localUrl: 'http://127.0.0.1:1',
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery('/tmp/shop'),
    };
    const results = await runChecks(ctx);
    for (const check of SERVICE_CHECKS) {
      const one = result(results, check.id);
      expect(one.skipped, check.id).toBe(true);
      expect(one.passed, check.id).toBe(true);
      expect(one.evidence, check.id).toContain('"services"');
    }
  });

  it('skips with the reason when no page used the service', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS], routes: ['/'] });
    const results = await runChecks(rig.ctx);
    for (const id of ['underneath/outside-service-errors', 'underneath/outside-service-slow']) {
      expect(result(results, id).skipped, id).toBe(true);
      expect(result(results, id).summary, id).toContain('no page used');
    }
    expect(result(results, 'underneath/recovery').skipped).toBe(true);
  });
});

describe('restart check', () => {
  it('passes when the app comes back and its pages work again', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS] });
    const one = await restartRecoveryCheck.run(rig.ctx);
    expect(one.passed).toBe(true);
    expect(one.skipped).toBeUndefined();
    expect(one.summary).toContain('started again in 0.1 s');
    expect(one.summary).toContain('all 2 pages worked');
    expect(rig.restarts()).toBe(1);
  });

  it('fails, showing the app output, when the app cannot start again', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS] });
    const ctx: CheckContext = {
      ...rig.ctx,
      restartApp: () =>
        Promise.resolve({
          ok: false,
          message:
            'The app exited early.\nRecent stderr:\nError: lock file exists, refusing to start',
        }),
    };
    const one = await restartRecoveryCheck.run(ctx);
    expect(one.passed).toBe(false);
    expect(one.severity).toBe('high');
    expect(one.summary).toContain('did not start again');
    expect(one.evidence).toContain('lock file exists');
    expect(one.evidence).not.toContain('\n');
    expect(one.fixHint).toContain('lock');
  });

  it('fails when pages that worked before do not work after the restart', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS] });
    rig.shop.breakHomePageOnRestart();
    const one = await restartRecoveryCheck.run(rig.ctx);
    expect(one.passed).toBe(false);
    expect(one.severity).toBe('high');
    expect(one.summary).toContain('1 of 2 pages that worked before did not work after a restart');
    expect(one.affectedTarget).toBe('/');
  });

  it('skips when CrashBuddy did not start the app itself', async () => {
    const rig = await buildRig({ mode: 'good', services: [PAYMENTS], restartable: false });
    const one = await restartRecoveryCheck.run(rig.ctx);
    expect(one.skipped).toBe(true);
    expect(one.summary).toContain('did not start this app itself');
  });

  it('skips when there is no running app', async () => {
    const one = await restartRecoveryCheck.run({
      targetPath: '/tmp/shop',
      discoveredRoutes: [],
      discovery: createEmptyDiscovery('/tmp/shop'),
    });
    expect(one.skipped).toBe(true);
    expect(one.summary).toContain('no running app');
  });
});
