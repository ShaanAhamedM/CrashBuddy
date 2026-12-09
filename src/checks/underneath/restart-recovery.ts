import { throwIfAborted } from '../../core/abort.js';
import { summarizeStartFailure } from '../../harness/start-failure.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import { isNormalAnswer, visitPage, waitForPagesToRecover } from './page-visit.js';
import { selectProbeRoutes } from './probe-routes.js';
import { faultTimingsOf } from './timings.js';

const CHECK_ID = 'underneath/restart-recovery';
const MAX_ROUTES = 8;

function skipped(startedAt: number, summary: string, evidence: string): CheckResult {
  return {
    id: CHECK_ID,
    passed: true,
    skipped: true,
    severity: 'info',
    summary,
    evidence,
    durationMs: elapsedMs(startedAt),
  };
}

function seconds(ms: number): string {
  return String(Math.round(ms / 100) / 10);
}

/**
 * Stops the app the way a crash or a deploy would, starts it again the same way, and checks the
 * pages that worked before work again. Catches apps that cannot start a second time (a lock file
 * left behind, a port still held, start-up that assumes an empty database).
 */
export const restartRecoveryCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Survives a Restart',
  category: 'chaos',
  description:
    'Stops the app, starts it again the same way, and checks the pages that worked before still work.',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    if (ctx.localUrl === undefined) {
      return skipped(
        startedAt,
        'Skipped: there is no running app to restart.',
        'CrashBuddy restarts only an app it started itself.',
      );
    }
    if (ctx.restartApp === undefined) {
      return skipped(
        startedAt,
        'Skipped: CrashBuddy did not start this app itself, so it cannot restart it.',
        'A restart is only possible when CrashBuddy starts the app (not with --url, not for Next.js projects or plain HTML sites).',
      );
    }

    const timings = faultTimingsOf(ctx);
    const working: string[] = [];
    for (const route of selectProbeRoutes(ctx, MAX_ROUTES)) {
      if (isNormalAnswer(await visitPage(ctx, route, timings.baselineTimeoutMs))) {
        working.push(route);
      }
    }
    if (working.length === 0) {
      return skipped(
        startedAt,
        'Skipped: no page answered normally before the restart, so there is nothing to compare.',
        'Fix the failing pages first.',
      );
    }

    const outcome = await ctx.restartApp();
    if (!outcome.ok) {
      throwIfAborted(ctx.signal, 'Restart check aborted.');
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Your app did not start again after it was stopped.',
        evidence: summarizeStartFailure(outcome.message),
        fixHint:
          'Look for something the first start leaves behind: a lock or pid file, a port that stays taken, or start-up steps that only work on a fresh database.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const stuck = await waitForPagesToRecover(ctx, working);
    if (stuck.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `${String(stuck.length)} of ${String(working.length)} pages that worked before did not work after a restart.`,
        evidence: stuck
          .map(
            (route) =>
              `${route}: still failing ${String(timings.recoveryWaitMs / 1000)} s after the app was ready again`,
          )
          .join('\n'),
        affectedTarget: stuck[0] ?? '/',
        fixHint:
          'Something your pages need was lost or never set up again by the restart (a session store, a cache, a migration, a file). Check what these pages depend on.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Your app started again in ${seconds(outcome.readyAfterMs)} s and all ${String(working.length)} pages worked.`,
      evidence: working.join('\n'),
      durationMs: elapsedMs(startedAt),
    };
  },
};
