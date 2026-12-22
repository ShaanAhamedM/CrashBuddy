import type { BrowserSession } from '../checks/browser/launcher.js';
import type { CageController } from '../harness/cage-controller.js';
import type { ServerLogSpy } from '../harness/log-spy.js';
import type { RestartOutcome } from '../harness/project-server.js';
import type { FaultTimings } from '../checks/underneath/timings.js';
import type { ServiceHarness } from '../services/service-harness.js';
import type { AuthConfig } from './auth.js';
import type { DiscoveredProject } from './discovery.js';

export type CheckCategory =
  | 'auth'
  | 'concurrency'
  | 'chaos'
  | 'config'
  | 'observability'
  | 'browser'
  | 'cage';

export type CheckSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export interface CheckContext {
  /** Absolute path to the target repository being audited. */
  readonly targetPath: string;
  /** Optional running local or preview URL for active checks. */
  readonly localUrl?: string;
  /** Captured stdout/stderr log buffer when CrashBuddy manages a local server. */
  readonly serverLogs?: ServerLogSpy;
  /** Optional active Production Cage controller attached to the local Next.js server. */
  readonly cage?: CageController;
  /** Configured V8 memory limit in MB when the Production Cage is enabled. */
  readonly cageMemoryLimitMb?: number;
  /** Discovered application routes (e.g., ['/api/auth', '/dashboard']). */
  readonly discoveredRoutes: readonly string[];
  /** Optional route paths or trailing-wildcard prefixes (e.g., '/api/reset', '/api/internal/*') excluded from runtime probes. */
  readonly ignoredRoutes?: readonly string[];
  /** Allows load, concurrency, and large-payload checks against non-loopback hosts. */
  readonly allowRemoteLoad?: boolean;
  /** Lets checks look things up on the internet. Off unless the user passes --online. */
  readonly allowOnlineLookups?: boolean;
  /** Skips headless Chromium browser and frontend chaos checks when true. */
  readonly skipBrowser?: boolean;
  /** Why Chromium could not start on this computer, when it could not. Browser checks then skip. */
  readonly browserUnavailable?: string;
  /** Optional shared Chromium browser session reused across browser checks. */
  readonly browserSession?: BrowserSession;
  /** Optional authenticated user identities for cross-account IDOR and private cache checks. */
  readonly auth?: AuthConfig;
  /** Stand-in services CrashBuddy started for the app, when the project listed any. */
  readonly services?: ServiceHarness;
  /** Overrides how long the checks that break things underneath the app wait. Defaults apply. */
  readonly faultTimings?: Partial<FaultTimings>;
  /** Stops the app CrashBuddy started and starts it again. Absent when CrashBuddy did not start it. */
  readonly restartApp?: () => Promise<RestartOutcome>;
  /** Optional abort signal fired when an audit is cancelled or the host process shuts down. */
  readonly signal?: AbortSignal;
  /** Static Next.js project discovery metadata. */
  readonly discovery: DiscoveredProject;
}

/** A place in the project's files that a finding points to. Paths are relative to the project. */
export interface FindingLocation {
  readonly file: string;
  /** 1-based line number, when the check knows it. */
  readonly line?: number;
}

export interface CheckResult {
  /** Unique identifier matching the executing CheckPlugin. */
  readonly id: string;
  /** True when the check passed without detecting an issue. */
  readonly passed: boolean;
  /** True when the check was skipped (e.g., runtime check without a running server). */
  readonly skipped?: boolean;
  /** Impact level of the check finding. */
  readonly severity: CheckSeverity;
  /** Concise human-readable summary of the outcome. */
  readonly summary: string;
  /** Concrete proof or diagnostic output backing the result. */
  readonly evidence: string;
  /** Specific file path or route affected by the finding, if applicable. */
  readonly affectedTarget?: string;
  /** Exact files (and lines) behind the finding, for checks that read project files. */
  readonly locations?: readonly FindingLocation[];
  /** Actionable remediation guidance when a check fails. */
  readonly fixHint?: string;
  /** Execution wall-clock time in milliseconds. */
  readonly durationMs: number;
}

export interface CheckPlugin {
  readonly id: string;
  readonly name: string;
  readonly category: CheckCategory;
  readonly description?: string;
  /** True when the check probes a running server (so code fixes require rebuilding before re-checking). */
  readonly requiresServer: boolean;
  /**
   * True for checks that attack the API routes a project has. When the project is not Next.js and
   * no routes were found in its code, the run skips the check, because "nothing found" would
   * otherwise look like a pass.
   */
  readonly needsApiRoutes?: boolean;
  /**
   * Says whether this check has anything to look at in the project. A check that answers false is
   * left out of a normal run (it is not "skipped"), so a PHP-only check never clutters the report of
   * a Node project. When a check is asked for by its id it runs anyway.
   */
  appliesTo?(ctx: CheckContext): boolean;
  run(ctx: CheckContext): Promise<CheckResult>;
}
