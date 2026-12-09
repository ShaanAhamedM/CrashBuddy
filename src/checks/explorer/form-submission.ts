import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { getSiteWalk, interactionCheckResult } from './site-walk.js';

const CHECK_ID = 'explorer/form-submission';

/** Fills each form with realistic fake data, submits it, and reports forms that crash or error. */
export const formSubmissionCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Form Submission Errors',
  category: 'browser',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const walk = await getSiteWalk(ctx, CHECK_ID, startedAt);
    if (!walk.ok) {
      return walk.skippedResult;
    }
    const { report } = walk;
    return interactionCheckResult(
      ctx,
      report,
      {
        id: CHECK_ID,
        tried: report.formsTried,
        entries: report.formProblems,
        skipReason: 'no form could be filled with fake data and submitted.',
        passSummary: `Submitted ${String(report.formsTried)} form(s) with fake data without a crash or server error.`,
        failSummary: (count) =>
          `${String(count)} form(s) caused an error when submitted with normal fake data.`,
        fixHint:
          'A normal visitor can send this data, so the server must handle it: validate the input, answer bad input with a clear 4xx message, and never let it crash into a 500 error.',
      },
      startedAt,
    );
  },
};
