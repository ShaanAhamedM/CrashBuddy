import { throwIfAborted } from '../../core/abort.js';
import { createUniqueToken } from '../../explorer/placeholders.js';
import { runJourney } from '../../explorer/journey-runner.js';
import { summarizeProblems } from '../../explorer/problem-watch.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { withIsolatedPage } from '../browser/launcher.js';
import { elapsedMs } from '../http-probe.js';
import { formatCappedEvidence, makePassResult } from '../project/project-files.js';
import { prepareJourneys } from './journey-setup.js';

const CHECK_ID = 'explorer/journeys';

/** Replays the user's own journeys (crashbuddy.journeys.json) once, alone, and reports any that fail. */
export const journeysCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Key User Journeys',
  category: 'browser',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const setup = await prepareJourneys(ctx, CHECK_ID, startedAt);
    if (!setup.ok) {
      return setup.skippedResult;
    }

    const failures: string[] = [];
    const warnings: string[] = [];
    for (const journey of setup.file.journeys) {
      throwIfAborted(ctx.signal, 'Journey check aborted.');
      const outcome = await withIsolatedPage(ctx, (page) =>
        runJourney({
          journey,
          baseUrl: setup.localUrl,
          page,
          values: { accounts: setup.accounts, unique: createUniqueToken() },
          scrub: setup.scrub,
          ...(ctx.ignoredRoutes !== undefined ? { ignoredRoutes: ctx.ignoredRoutes } : {}),
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        }),
      );
      if (!outcome.ok) {
        const seen =
          outcome.problems.length > 0
            ? ` The app reported: ${summarizeProblems(outcome.problems)}.`
            : '';
        failures.push(
          `"${journey.name}" failed at step ${String(outcome.failedStep)} (${outcome.stepLabel}): ${outcome.reason}${seen}`,
        );
      } else if (outcome.problems.length > 0) {
        warnings.push(
          `"${journey.name}" worked, but the app reported: ${summarizeProblems(outcome.problems)}`,
        );
      }
    }

    const total = setup.file.journeys.length;
    if (failures.length === 0 && warnings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        `All ${String(total)} journey(s) completed: ${setup.file.journeys.map((journey) => journey.name).join(', ')}.`,
        '',
      );
    }
    return {
      id: CHECK_ID,
      passed: false,
      severity: failures.length > 0 ? 'high' : 'medium',
      summary:
        failures.length > 0
          ? `${String(failures.length)} of ${String(total)} journey(s) failed.`
          : `${String(warnings.length)} journey(s) worked but the app reported errors along the way.`,
      evidence: formatCappedEvidence([...failures, ...warnings], false),
      affectedTarget: setup.file.journeys.map((journey) => journey.name).join(', '),
      fixHint:
        'Replay the failing step by hand in a browser. If the journey file is out of date, update the step; if the app is wrong, fix the page or endpoint that the step relies on.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
