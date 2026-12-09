import {
  createSecretScrubber,
  resolveAccounts,
  type ResolvedAccounts,
} from '../../explorer/placeholders.js';
import { loadJourneyFile, JOURNEY_FILE_NAME } from '../../explorer/journey-file.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckResult } from '../../types/check.js';
import type { JourneyFile } from '../../types/journey.js';
import { requireBrowserTarget } from '../browser/launcher.js';
import { makeSkippedResult } from '../project/project-files.js';

export type JourneySetup =
  | {
      readonly ok: true;
      readonly localUrl: string;
      readonly file: JourneyFile;
      readonly accounts: ResolvedAccounts;
      /** Hides secret account values in any text before it is shown. */
      readonly scrub: (text: string) => string;
    }
  | { readonly ok: false; readonly skippedResult: CheckResult };

/**
 * Everything a journey check needs: a running site, a browser, a valid journeys file and the test
 * account values. When one is missing the check is skipped with the reason, so the report says
 * honestly that the journeys were not tested (a broken file is the user's to fix, not a finding).
 */
export async function prepareJourneys(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): Promise<JourneySetup> {
  const target = requireBrowserTarget(ctx, checkId, startedAt);
  if (!target.ok) {
    return { ok: false, skippedResult: target.skippedResult };
  }
  const skip = (reason: string): JourneySetup => ({
    ok: false,
    skippedResult: makeSkippedResult(checkId, startedAt, reason),
  });

  let file: JourneyFile | undefined;
  let accounts: ResolvedAccounts;
  try {
    file = await loadJourneyFile(ctx.targetPath);
    if (file === undefined) {
      return skip(`no ${JOURNEY_FILE_NAME} in the project (it is optional).`);
    }
    accounts = resolveAccounts(file.accounts, process.env);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'the journeys file could not be used.';
    return skip(sanitizeForTerminal(message));
  }
  return {
    ok: true,
    localUrl: target.localUrl,
    file,
    accounts,
    scrub: createSecretScrubber(accounts),
  };
}
