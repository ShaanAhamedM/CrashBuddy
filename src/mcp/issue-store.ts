import { scrubCheckResult, type AuditRunResult } from '../core/audit-runner.js';
import type { FixDossierRerunContext } from '../core/format-dossier.js';
import { buildIssues, type Issue } from '../core/issues.js';
import {
  computeScoreFromResults,
  verdictForScore,
  type LaunchVerdictTier,
} from '../core/survival-score.js';
import type { AuthConfig } from '../types/auth.js';
import type { CheckResult } from '../types/check.js';

/** How many projects the server remembers at once. The oldest is forgotten first. */
export const MAX_REMEMBERED_PROJECTS = 10;

/** How an audit was run, so a later fix check can run the same way. */
export interface AuditSettings {
  /** The path the caller gave. Used to write the re-check commands. */
  readonly targetInput: string;
  readonly url?: string;
  readonly noServer: boolean;
  readonly noBrowser: boolean;
  readonly ignoreRoutes?: readonly string[];
  readonly authConfigPath?: string;
  readonly auth?: AuthConfig;
}

interface RememberedAudit {
  readonly targetPath: string;
  readonly isNextJs: boolean;
  readonly settings: AuditSettings;
  /** Latest result per check id, secrets already removed. */
  readonly results: ReadonlyMap<string, CheckResult>;
}

export interface IssueSnapshot {
  readonly targetPath: string;
  readonly score: number;
  readonly verdict: LaunchVerdictTier;
  readonly checksRun: number;
  readonly issues: readonly Issue[];
  readonly settings: AuditSettings;
  readonly isNextJs: boolean;
}

export function rerunContextOf(settings: AuditSettings): FixDossierRerunContext {
  return {
    targetInput: settings.targetInput,
    ...(settings.url !== undefined ? { url: settings.url } : {}),
    noServer: settings.noServer,
    noBrowser: settings.noBrowser,
    ...(settings.ignoreRoutes !== undefined ? { ignoreRoutes: settings.ignoreRoutes } : {}),
    ...(settings.authConfigPath !== undefined ? { authConfigPath: settings.authConfigPath } : {}),
    ...(settings.auth !== undefined ? { auth: settings.auth } : {}),
  };
}

/**
 * Remembers the latest audit of each project for the life of the MCP server, so an assistant can
 * list issues, open one, and check a fix without running the whole audit again. Nothing is written
 * to disk.
 */
export class IssueStore {
  private readonly audits = new Map<string, RememberedAudit>();

  /**
   * Keeps an audit's results. A full audit replaces what was remembered. A partial audit (only some
   * checks ran) updates just those checks. A check that was skipped never wipes an earlier answer,
   * because "did not run" says nothing about whether the problem is gone.
   */
  record(key: string, audit: AuditRunResult, settings: AuditSettings, partial: boolean): void {
    const previous = this.audits.get(key);
    const results = new Map<string, CheckResult>(partial ? previous?.results : undefined);
    for (const result of audit.results) {
      if (partial && result.skipped === true) {
        continue;
      }
      results.set(result.id, scrubCheckResult(result, settings.auth));
    }
    // Re-insert so the most recently used project is last in line to be forgotten.
    this.audits.delete(key);
    this.audits.set(key, {
      targetPath: audit.targetPath,
      isNextJs: audit.discovery.isNextJs,
      settings,
      results,
    });
    while (this.audits.size > MAX_REMEMBERED_PROJECTS) {
      const oldest = this.audits.keys().next();
      if (oldest.done === true) {
        break;
      }
      this.audits.delete(oldest.value);
    }
  }

  has(key: string): boolean {
    return this.audits.has(key);
  }

  snapshot(key: string): IssueSnapshot | undefined {
    const remembered = this.audits.get(key);
    if (remembered === undefined) {
      return undefined;
    }
    const results = [...remembered.results.values()];
    const score = computeScoreFromResults(results);
    return {
      targetPath: remembered.targetPath,
      score,
      verdict: verdictForScore(score),
      checksRun: results.filter((result) => result.skipped !== true).length,
      issues: buildIssues(results, remembered.targetPath, rerunContextOf(remembered.settings), {
        isNextJs: remembered.isNextJs,
      }),
      settings: remembered.settings,
      isNextJs: remembered.isNextJs,
    };
  }
}
