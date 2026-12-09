import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { getSiteWalk, interactionCheckResult } from './site-walk.js';

const CHECK_ID = 'explorer/click-errors';

/** Clicks the safe buttons of each page and reports clicks that cause errors or failed requests. */
export const clickErrorsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Button Click Errors',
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
        tried: report.clicksTried,
        entries: report.clickProblems,
        skipReason: 'no safe buttons were found to click.',
        passSummary: `Clicked ${String(report.clicksTried)} button(s) on ${String(report.pagesVisited.length)} page(s) without an error.`,
        failSummary: (count) => `${String(count)} button click(s) caused an error.`,
        fixHint:
          'Open the page, click the button and watch the browser console and network tab. Catch the error in the click handler, show the visitor a message when a request fails, and fix the endpoint if it returns an error.',
      },
      startedAt,
    );
  },
};
