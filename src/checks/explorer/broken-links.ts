import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import { formatCappedEvidence, makePassResult } from '../project/project-files.js';
import { endedEarlyNote, getSiteWalk } from './site-walk.js';

const CHECK_ID = 'explorer/broken-links';

/** Finds links on the running site that lead to a missing page or a server error. */
export const brokenLinksCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Broken Links',
  category: 'browser',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const walk = await getSiteWalk(ctx, CHECK_ID, startedAt);
    if (!walk.ok) {
      return walk.skippedResult;
    }
    const { report } = walk;
    const note = endedEarlyNote(report);

    if (report.brokenLinks.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        `Followed the links on ${String(report.pagesVisited.length)} page(s); none lead to a missing page.`,
        note,
      );
    }
    const hasServerError = report.brokenLinks.some((link) => link.status >= 500);
    return {
      id: CHECK_ID,
      passed: false,
      severity: hasServerError ? 'high' : 'medium',
      summary: `${String(report.brokenLinks.length)} link(s) lead to a missing page or a server error.`,
      evidence: formatCappedEvidence(
        report.brokenLinks.map(
          (link) =>
            `${link.from} -> ${link.to} (${link.status === 0 ? 'did not load' : `HTTP ${String(link.status)}`})`,
        ),
        false,
        [note],
      ),
      affectedTarget: Array.from(new Set(report.brokenLinks.map((link) => link.to)))
        .slice(0, 10)
        .join(', '),
      fixHint:
        'Fix or remove each link, or add a redirect from the old address to the new page. A visitor who clicks a dead link leaves.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
