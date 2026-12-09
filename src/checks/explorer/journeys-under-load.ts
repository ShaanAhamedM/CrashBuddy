import { throwIfAborted } from '../../core/abort.js';
import { DEFAULT_VISITORS } from '../../explorer/journey-file.js';
import { replayUnderLoad, type LoadReplayReport } from '../../explorer/load-replay.js';
import { summarizeProblems } from '../../explorer/problem-watch.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { Journey } from '../../types/journey.js';
import { withIsolatedPage } from '../browser/launcher.js';
import { elapsedMs } from '../http-probe.js';
import {
  formatCappedEvidence,
  makePassResult,
  makeSkippedResult,
} from '../project/project-files.js';
import { prepareJourneys } from './journey-setup.js';

const CHECK_ID = 'explorer/journeys-under-load';

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

interface JourneyVerdict {
  /** Problems to report for this journey (empty when it held up). */
  readonly findings: readonly string[];
  readonly breaks: boolean;
  /** A line for the evidence of a passing run. */
  readonly note: string;
}

function judge(journey: Journey, report: LoadReplayReport): JourneyVerdict {
  const name = `"${journey.name}"`;
  if (report.kind === 'fails-alone') {
    return {
      findings: [],
      breaks: false,
      note: `${name} was not load-tested: it already fails for a single visitor (see explorer/journeys). A journey must also work when it is run again, so use {{unique}} for anything that has to be new.`,
    };
  }
  const findings: string[] = [];
  const first = report.failures[0];
  const seen = report.problems.length > 0 ? summarizeProblems(report.problems) : undefined;
  if (first !== undefined) {
    const reported = seen !== undefined ? ` The app reported: ${seen}.` : '';
    findings.push(
      `${name} with ${String(report.visitors)} visitors at once: ${String(report.failures.length)} failed. First failure: visitor ${String(first.visitor)} at step ${String(first.failedStep)} (${first.stepLabel}): ${first.reason}${reported}`,
    );
  }
  if (report.slowedDown) {
    findings.push(
      `${name} slowed down: the slowest of ${String(report.visitors)} visitors took ${seconds(report.slowestMs)} against ${seconds(report.aloneMs)} alone.`,
    );
  }
  if (seen !== undefined && first === undefined) {
    findings.push(
      `${name} with ${String(report.visitors)} visitors at once worked, but the app reported: ${seen}`,
    );
  }
  return {
    findings,
    breaks: first !== undefined,
    note: `${name}: ${String(report.visitors)} visitors at once, slowest ${seconds(report.slowestMs)} (${seconds(report.aloneMs)} alone).`,
  };
}

/** Replays each journey with several visitors at the same time and reports failures and slowdowns. */
export const journeysUnderLoadCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Key User Journeys Under Load',
  category: 'browser',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const setup = await prepareJourneys(ctx, CHECK_ID, startedAt);
    if (!setup.ok) {
      return setup.skippedResult;
    }

    const verdicts: JourneyVerdict[] = [];
    let measured = 0;
    for (const journey of setup.file.journeys) {
      throwIfAborted(ctx.signal, 'Journey load check aborted.');
      const report = await replayUnderLoad({
        journey,
        baseUrl: setup.localUrl,
        visitors: journey.visitors ?? DEFAULT_VISITORS,
        accounts: setup.accounts,
        scrub: setup.scrub,
        openPage: (use) => withIsolatedPage(ctx, use),
        ...(ctx.ignoredRoutes !== undefined ? { ignoredRoutes: ctx.ignoredRoutes } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (report.kind === 'measured') {
        measured += 1;
      }
      verdicts.push(judge(journey, report));
    }

    if (measured === 0) {
      return makeSkippedResult(
        CHECK_ID,
        startedAt,
        'every journey already fails for a single visitor, so there is nothing to load-test (see explorer/journeys).',
      );
    }
    const findings = verdicts.flatMap((verdict) => verdict.findings);
    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        `${String(measured)} journey(s) held up with several visitors at once.`,
        verdicts.map((verdict) => verdict.note).join('\n'),
      );
    }
    return {
      id: CHECK_ID,
      passed: false,
      severity: verdicts.some((verdict) => verdict.breaks) ? 'high' : 'medium',
      summary: `${String(findings.length)} problem(s) when several visitors used the journeys at once.`,
      evidence: formatCappedEvidence(findings, false),
      affectedTarget: setup.file.journeys.map((journey) => journey.name).join(', '),
      fixHint:
        'Look for shared state that breaks when two people act at once: a unique-value race, a lock or connection pool that is too small, or a slow query. Reproduce with the visitors count raised in the journeys file.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
