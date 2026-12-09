import type { LiveService, ServiceHarness } from '../../services/service-harness.js';
import type { CheckContext } from '../../types/check.js';
import { judgeAnswer, type FaultVerdict, type PageAnswer } from './fault-judge.js';
import { isNormalAnswer, visitPage, waitForPagesToRecover } from './page-visit.js';
import { selectProbeRoutes } from './probe-routes.js';
import { faultTimingsOf } from './timings.js';

const ALIVE_PROBE_TIMEOUT_MS = 3_000;

export interface PageResult {
  readonly route: string;
  readonly answer: PageAnswer;
  readonly verdict: FaultVerdict;
}

/** What happened when one service was broken in one way. */
export interface FaultOutcome {
  readonly fault: string;
  readonly pages: readonly PageResult[];
  /** True when the app stopped answering altogether and did not come back by itself. */
  readonly appDied: boolean;
  /** Pages that did not answer normally again within the recovery time (the app was alive). */
  readonly stuckRoutes: readonly string[];
}

export interface ServiceRun {
  readonly name: string;
  readonly kind: LiveService['kind'];
  /** Pages that used the service during a visit. Empty when none did. */
  readonly usedBy: readonly string[];
  readonly outcomes: readonly FaultOutcome[];
  /** Why this service could not be tested at all, when something else made that impossible. */
  readonly notTestedBecause?: string;
}

export interface FaultRun {
  readonly services: readonly ServiceRun[];
  /** Set when the app died and could not be started again, so the rest could not be tested. */
  readonly stoppedBecause?: string;
}

/** Pages that use the service: those where it was asked something during a healthy visit. */
async function findPagesUsing(ctx: CheckContext, service: LiveService): Promise<string[]> {
  const users: string[] = [];
  for (const route of selectProbeRoutes(ctx)) {
    const before = service.usage();
    const answer = await visitPage(ctx, route, faultTimingsOf(ctx).baselineTimeoutMs);
    // A page that does not work even when everything is healthy cannot say anything about faults.
    if (service.usage() > before && isNormalAnswer(answer)) {
      users.push(route);
    }
  }
  return users;
}

async function isAppAnswering(ctx: CheckContext): Promise<boolean> {
  return (await visitPage(ctx, '/', ALIVE_PROBE_TIMEOUT_MS)).kind === 'answered';
}

async function breakAndVisit(
  ctx: CheckContext,
  service: LiveService,
  fault: string,
  routes: readonly string[],
): Promise<PageResult[]> {
  await service.breakIt(fault);
  try {
    const { faultTimeoutMs, slowWaitThresholdMs } = faultTimingsOf(ctx);
    const judgeWaiting = service.kind === 'fake-api' && fault === 'slow';
    return await Promise.all(
      routes.map(async (route) => {
        const answer = await visitPage(ctx, route, faultTimeoutMs);
        return {
          route,
          answer,
          verdict: judgeAnswer(answer, { judgeWaiting, slowWaitThresholdMs }),
        };
      }),
    );
  } finally {
    await service.fix();
  }
}

async function runService(
  ctx: CheckContext,
  service: LiveService,
): Promise<{ run: ServiceRun; stoppedBecause?: string }> {
  const usedBy = await findPagesUsing(ctx, service);
  const outcomes: FaultOutcome[] = [];
  let stoppedBecause: string | undefined;

  for (const fault of usedBy.length > 0 ? service.faults : []) {
    const pages = await breakAndVisit(ctx, service, fault, usedBy);
    const stuckRoutes = await waitForPagesToRecover(ctx, usedBy);
    const appDied = stuckRoutes.length > 0 && !(await isAppAnswering(ctx));
    outcomes.push({
      fault,
      pages,
      appDied,
      stuckRoutes: appDied ? [] : stuckRoutes,
    });

    if (appDied) {
      // Bring the app back, so the other faults can still be tried.
      const restarted = ctx.restartApp !== undefined ? await ctx.restartApp() : undefined;
      if (restarted === undefined || !restarted.ok) {
        stoppedBecause = `the app stopped after "${service.name}" failed (${fault}) and could not be started again`;
        break;
      }
    }
  }
  return {
    run: { name: service.name, kind: service.kind, usedBy, outcomes },
    ...(stoppedBecause !== undefined ? { stoppedBecause } : {}),
  };
}

async function executeFaultRun(ctx: CheckContext, harness: ServiceHarness): Promise<FaultRun> {
  const runs: ServiceRun[] = [];
  let stoppedBecause: string | undefined;
  for (const service of harness.services) {
    if (stoppedBecause !== undefined) {
      runs.push({
        name: service.name,
        kind: service.kind,
        usedBy: [],
        outcomes: [],
        notTestedBecause: stoppedBecause,
      });
      continue;
    }
    const result = await runService(ctx, service);
    runs.push(result.run);
    stoppedBecause = result.stoppedBecause;
  }
  return { services: runs, ...(stoppedBecause !== undefined ? { stoppedBecause } : {}) };
}

const runs = new WeakMap<ServiceHarness, Promise<FaultRun>>();

/**
 * Breaks every listed service in every way it can fail, once per audit, and remembers what the
 * pages did. The faults checks each read their own part of this one run, so the services are only
 * broken once. Returns `undefined` when there is nothing to run (no services, or no app address).
 */
export function getFaultRun(ctx: CheckContext): Promise<FaultRun> | undefined {
  const harness = ctx.services;
  if (harness === undefined || harness.services.length === 0 || ctx.localUrl === undefined) {
    return undefined;
  }
  let run = runs.get(harness);
  if (run === undefined) {
    run = executeFaultRun(ctx, harness);
    runs.set(harness, run);
  }
  return run;
}
