import { Console } from 'node:console';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { checkRequiresServer, getRegisteredCheckCatalog } from '../checks/catalog.js';
import { parseHttpBaseUrl } from '../checks/http-probe.js';
import { DEFAULT_CHECK_PLUGINS } from '../checks/index.js';
import { parseIgnoreRoutesOption } from '../checks/route-filter.js';
import { createAbortError, isSignalAborted } from '../core/abort.js';
import {
  parseOnlyCheckIds,
  runAudit,
  selectCheckPlugins,
  validateTargetDirectory,
  type AuditRunOptions,
  type AuditRunResult,
} from '../core/audit-runner.js';
import { loadAndMergeAuthConfig, redactAuthSecretsFromText } from '../core/auth-config.js';
import {
  buildJsonAuditReportPayload,
  formatFixDossier,
  type FixDossierRerunContext,
} from '../core/format-dossier.js';
import { sanitizeForTerminal } from '../core/terminal-text.js';
import { SCORE_AREAS, type ScoreAreaId } from '../core/score-summary.js';
import { CRASHBUDDY_VERSION } from '../core/version.js';
import { hasControlChar } from '../core/text-guards.js';
import { discoverProject } from '../discovery/project.js';
import { waitWithTimeout } from '../harness/process-tree.js';
import { loadProjectRules } from '../rules/project-rules.js';
import type { AuthConfig } from '../types/auth.js';
import type { CheckPlugin } from '../types/check.js';
import type { DiscoveredProject } from '../types/discovery.js';
import { IssueStore, rerunContextOf, type AuditSettings, type IssueSnapshot } from './issue-store.js';
import {
  findIssue,
  ISSUE_AREAS,
  ISSUE_SEVERITIES,
  listIssuesPayload,
  MAX_ISSUE_LIMIT,
  verifyFixPayload,
  type IssueFilter,
} from './issue-tools.js';

const MCP_SHUTDOWN_DRAIN_TIMEOUT_MS = 3_000;

const CRASHBUDDY_TOOLS: readonly Tool[] = [
  {
    name: 'crashbuddy_discover',
    description:
      'Discover the detected web stacks, and for Next.js projects the routes, API endpoints, HTTP methods, Server Actions, proxy/middleware, and env variable key names (never secret values), in a project directory.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the project directory.',
        },
      },
      required: ['targetDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_list_checks',
    description: 'List all registered CrashBuddy audit check IDs, names, categories, and descriptions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_audit',
    description:
      'Run CrashBuddy security, load (loopback-only), chaos, and browser audits against a web project and return structured JSON findings plus a Markdown Fix Dossier. Because CrashBuddy skips "next build" when .next/BUILD_ID already exists, always pass forceBuild: true when re-running after editing code. Pass authConfigPath (relative paths are resolved against targetDir) to run authenticated checks such as auth/idor-cross-account and auth/private-cache-headers.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the target repository directory.',
        },
        onlyChecks: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of check IDs to run instead of the full suite.',
        },
        ignoreRoutes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional route paths or trailing-wildcard prefixes to exclude from runtime probes.',
        },
        noServer: {
          type: 'boolean',
          description: 'Skip starting the project locally.',
        },
        noBrowser: {
          type: 'boolean',
          description: 'Skip headless Chromium browser checks.',
        },
        forceBuild: {
          type: 'boolean',
          description:
            'Force a fresh Next.js production build before launching. CrashBuddy skips "next build" when .next/BUILD_ID already exists, so you must set forceBuild: true after editing code to audit your changes (not needed for static-only checks).',
        },
        url: {
          type: 'string',
          description: 'Optional running http:// or https:// target URL to probe instead of starting a local server.',
        },
        authConfigPath: {
          type: 'string',
          description:
            'Optional path to an auth config JSON file defining userA/userB headers and ownedRoutes for authenticated checks (e.g., auth/idor-cross-account, auth/private-cache-headers). Relative paths are resolved against targetDir.',
        },
      },
      required: ['targetDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_verify_check',
    description:
      'Re-run a single CrashBuddy check ID against a target directory to verify a fix and return structured JSON plus a Markdown Fix Dossier. Pass forceBuild: true after editing code so Next.js rebuilds instead of auditing a stale .next build; for checks that require a running server, forceBuild defaults to true automatically unless forceBuild: false is explicitly set. Pass authConfigPath (relative paths are resolved against targetDir) to verify authenticated checks such as auth/idor-cross-account and auth/private-cache-headers.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the target repository directory.',
        },
        checkId: {
          type: 'string',
          description: 'Exact CrashBuddy check ID to run (e.g., "config/leaked-client-secrets").',
        },
        ignoreRoutes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional route paths or trailing-wildcard prefixes to exclude from runtime probes.',
        },
        noServer: {
          type: 'boolean',
          description: 'Skip starting the project locally.',
        },
        noBrowser: {
          type: 'boolean',
          description: 'Skip headless Chromium browser checks.',
        },
        forceBuild: {
          type: 'boolean',
          description:
            'Force a fresh Next.js production build before launching. Always set forceBuild: true after editing code for server-dependent checks so your fix is included; defaults to true for checks that require a running server (pass forceBuild: false only if no code changed since the last build) and false for static source-file checks.',
        },
        authConfigPath: {
          type: 'string',
          description:
            'Optional path to an auth config JSON file defining userA/userB headers and ownedRoutes for authenticated checks (e.g., auth/idor-cross-account, auth/private-cache-headers). Relative paths are resolved against targetDir.',
        },
      },
      required: ['targetDir', 'checkId'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_list_issues',
    description:
      'List the open issues from the latest crashbuddy_audit of a project, worst first, with the score and verdict. Each issue has an id, severity, area, title, and the files and lines it points at. Run crashbuddy_audit first. Use crashbuddy_get_issue for the proof and a ready-to-paste fix prompt.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the project directory that was audited.',
        },
        minSeverity: {
          type: 'string',
          enum: [...ISSUE_SEVERITIES],
          description: 'Only show issues at this severity or worse.',
        },
        area: {
          type: 'string',
          enum: [...ISSUE_AREAS],
          description: 'Only show issues in this score area.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_ISSUE_LIMIT,
          description: 'Most issues to return. Defaults to 25.',
        },
      },
      required: ['targetDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_get_issue',
    description:
      'Get one open issue in full: what is wrong, where (files and lines), the evidence, a fix hint, a ready-to-paste fixPrompt, and the command that checks it again. Use an id from crashbuddy_list_issues.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the project directory that was audited.',
        },
        issueId: {
          type: 'string',
          description: 'Issue id from crashbuddy_list_issues (it is the check id).',
        },
      },
      required: ['targetDir', 'issueId'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashbuddy_verify_fix',
    description:
      'After fixing an issue, run just its check again the same way the audit ran, and report whether it is fixed, the score before and after, and the next issue to work on. Does not change any files. Pass forceBuild: true after editing a Next.js project that needs a rebuild.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the project directory that was audited.',
        },
        issueId: {
          type: 'string',
          description: 'Issue id from crashbuddy_list_issues (it is the check id).',
        },
        forceBuild: {
          type: 'boolean',
          description:
            'Force a fresh Next.js production build first. Defaults to true for Next.js checks that need a running server.',
        },
      },
      required: ['targetDir', 'issueId'],
      additionalProperties: false,
    },
  },
];

export interface CrashBuddyMcpServerHooks {
  readonly onRequestStart?: () => void;
  readonly onRequestEnd?: () => void;
  readonly runAuditImpl?: (options: AuditRunOptions) => Promise<AuditRunResult>;
}

function scrubMcpText(text: string, auth?: AuthConfig): string {
  return text
    .split('\n')
    .map((line) => redactAuthSecretsFromText(redactSecretsInText(line), auth))
    .join('\n');
}

/**
 * Abort-aware FIFO serialization queue ensuring concurrent `crashbuddy_audit` /
 * `crashbuddy_verify_check` calls never race over `.next/` builds, local server ports,
 * or duplicate Chromium processes.
 */
class AuditExecutionQueue {
  private active = false;
  private readonly waiters: {
    readonly start: () => void;
    readonly cancel: (error: Error) => void;
  }[] = [];

  public async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    if (isSignalAborted(signal)) {
      throw signal !== undefined
        ? createAbortError(signal, 'MCP audit request cancelled before starting.')
        : new Error('MCP audit request cancelled before starting.');
    }

    if (this.active) {
      await new Promise<void>((resolveTurn, rejectTurn) => {
        let settled = false;
        const cleanup = (): void => {
          signal?.removeEventListener('abort', onAbort);
        };
        const waiter = {
          start: (): void => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            resolveTurn();
          },
          cancel: (error: Error): void => {
            if (settled) {
              return;
            }
            settled = true;
            cleanup();
            rejectTurn(error);
          },
        };
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          waiter.cancel(
            signal !== undefined
              ? createAbortError(signal, 'MCP audit request cancelled while queued.')
              : new Error('MCP audit request cancelled while queued.'),
          );
        };

        this.waiters.push(waiter);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    } else {
      this.active = true;
    }

    if (isSignalAborted(signal)) {
      this.release();
      throw signal !== undefined
        ? createAbortError(signal, 'MCP audit request cancelled before execution.')
        : new Error('MCP audit request cancelled before execution.');
    }

    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next !== undefined) {
      next.start();
    } else {
      this.active = false;
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  toolName: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `Unexpected argument "${sanitizeForTerminal(key)}" for tool "${toolName}".`,
      );
    }
  }
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): string {
  const val = record[key];
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Argument "${key}" for tool "${toolName}" must be a non-empty string.`);
  }
  if (hasControlChar(val)) {
    throw new Error(
      `Argument "${key}" for tool "${toolName}" cannot contain control or NUL characters.`,
    );
  }
  return val.trim();
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): string | undefined {
  const val = record[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'string' || val.trim() === '') {
    throw new Error(`Optional argument "${key}" for tool "${toolName}" must be a non-empty string.`);
  }
  if (hasControlChar(val)) {
    throw new Error(
      `Optional argument "${key}" for tool "${toolName}" cannot contain control or NUL characters.`,
    );
  }
  return val.trim();
}

function readOptionalBoolean(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): boolean | undefined {
  const val = record[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== 'boolean') {
    throw new Error(`Optional argument "${key}" for tool "${toolName}" must be a boolean.`);
  }
  return val;
}

function readOptionalStringArray(
  record: Record<string, unknown>,
  key: string,
  toolName: string,
): readonly string[] | undefined {
  const val = record[key];
  if (val === undefined) {
    return undefined;
  }
  if (!Array.isArray(val)) {
    throw new Error(`Optional argument "${key}" for tool "${toolName}" must be an array of strings.`);
  }
  const items: string[] = [];
  for (const item of val) {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(
        `Every element of "${key}" for tool "${toolName}" must be a non-empty string.`,
      );
    }
    if (hasControlChar(item)) {
      throw new Error(
        `Elements of "${key}" for tool "${toolName}" cannot contain control or NUL characters.`,
      );
    }
    items.push(item.trim());
  }
  return items;
}

function parseDiscoverArgs(rawArgs: unknown): { readonly targetDir: string } {
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashbuddy_discover" must be a JSON object.');
  }
  assertAllowedKeys(rawArgs, new Set(['targetDir']), 'crashbuddy_discover');
  return {
    targetDir: readRequiredString(rawArgs, 'targetDir', 'crashbuddy_discover'),
  };
}

function parseListChecksArgs(rawArgs: unknown): void {
  if (rawArgs === undefined) {
    return;
  }
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashbuddy_list_checks" must be an empty JSON object.');
  }
  assertAllowedKeys(rawArgs, new Set<string>(), 'crashbuddy_list_checks');
}

function parseListIssuesArgs(rawArgs: unknown): {
  readonly targetDir: string;
  readonly filter: IssueFilter;
} {
  const tool = 'crashbuddy_list_issues';
  if (!isPlainObject(rawArgs)) {
    throw new Error(`Arguments for "${tool}" must be a JSON object.`);
  }
  assertAllowedKeys(rawArgs, new Set(['targetDir', 'minSeverity', 'area', 'limit']), tool);
  const targetDir = readRequiredString(rawArgs, 'targetDir', tool);
  const minSeverity = readOptionalString(rawArgs, 'minSeverity', tool);
  const area = readOptionalString(rawArgs, 'area', tool);
  const rawLimit = rawArgs['limit'];
  let limit: number | undefined;
  if (rawLimit !== undefined) {
    if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw new Error(`Optional argument "limit" for tool "${tool}" must be a positive integer.`);
    }
    limit = Math.min(rawLimit, MAX_ISSUE_LIMIT);
  }
  const severity = ISSUE_SEVERITIES.find((candidate) => candidate === minSeverity);
  if (minSeverity !== undefined && severity === undefined) {
    throw new Error(
      `Optional argument "minSeverity" for tool "${tool}" must be one of: ${ISSUE_SEVERITIES.join(', ')}.`,
    );
  }
  const areaId: ScoreAreaId | undefined = SCORE_AREAS.find((candidate) => candidate.id === area)?.id;
  if (area !== undefined && areaId === undefined) {
    throw new Error(
      `Optional argument "area" for tool "${tool}" must be one of: ${ISSUE_AREAS.join(', ')}.`,
    );
  }
  return {
    targetDir,
    filter: {
      ...(severity !== undefined ? { minSeverity: severity } : {}),
      ...(areaId !== undefined ? { area: areaId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    },
  };
}

function parseIssueArgs(
  rawArgs: unknown,
  tool: 'crashbuddy_get_issue' | 'crashbuddy_verify_fix',
): { readonly targetDir: string; readonly issueId: string; readonly forceBuild?: boolean } {
  if (!isPlainObject(rawArgs)) {
    throw new Error(`Arguments for "${tool}" must be a JSON object.`);
  }
  assertAllowedKeys(
    rawArgs,
    new Set(tool === 'crashbuddy_verify_fix' ? ['targetDir', 'issueId', 'forceBuild'] : ['targetDir', 'issueId']),
    tool,
  );
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', tool);
  return {
    targetDir: readRequiredString(rawArgs, 'targetDir', tool),
    issueId: readRequiredString(rawArgs, 'issueId', tool),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
  };
}

interface ParsedAuditArgs {
  readonly targetDir: string;
  readonly onlyChecks?: readonly string[];
  readonly ignoreRoutes?: readonly string[];
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly forceBuild?: boolean;
  readonly url?: string;
  readonly authConfigPath?: string;
}

function parseAuditArgs(rawArgs: unknown): ParsedAuditArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashbuddy_audit" must be a JSON object.');
  }
  assertAllowedKeys(
    rawArgs,
    new Set([
      'targetDir',
      'onlyChecks',
      'ignoreRoutes',
      'noServer',
      'noBrowser',
      'forceBuild',
      'url',
      'authConfigPath',
    ]),
    'crashbuddy_audit',
  );

  const targetDir = readRequiredString(rawArgs, 'targetDir', 'crashbuddy_audit');
  const rawOnlyChecks = readOptionalStringArray(rawArgs, 'onlyChecks', 'crashbuddy_audit');
  let onlyChecks: readonly string[] | undefined;
  if (rawOnlyChecks !== undefined) {
    if (rawOnlyChecks.length === 0) {
      throw new Error(
        'Optional argument "onlyChecks" for tool "crashbuddy_audit" must contain at least one check ID when provided.',
      );
    }
    onlyChecks = parseOnlyCheckIds(rawOnlyChecks);
  }
  const rawIgnoreRoutes = readOptionalStringArray(rawArgs, 'ignoreRoutes', 'crashbuddy_audit');
  const ignoreRoutes =
    rawIgnoreRoutes !== undefined ? parseIgnoreRoutesOption(rawIgnoreRoutes) : undefined;
  const noServer = readOptionalBoolean(rawArgs, 'noServer', 'crashbuddy_audit');
  const noBrowser = readOptionalBoolean(rawArgs, 'noBrowser', 'crashbuddy_audit');
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', 'crashbuddy_audit');
  const url = readOptionalString(rawArgs, 'url', 'crashbuddy_audit');
  if (url !== undefined) {
    parseHttpBaseUrl(url);
  }
  const authConfigPath = readOptionalString(rawArgs, 'authConfigPath', 'crashbuddy_audit');

  return {
    targetDir,
    ...(onlyChecks !== undefined ? { onlyChecks } : {}),
    ...(ignoreRoutes !== undefined ? { ignoreRoutes } : {}),
    ...(noServer !== undefined ? { noServer } : {}),
    ...(noBrowser !== undefined ? { noBrowser } : {}),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(authConfigPath !== undefined ? { authConfigPath } : {}),
  };
}

interface ParsedVerifyArgs {
  readonly targetDir: string;
  readonly checkId: string;
  readonly ignoreRoutes?: readonly string[];
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly forceBuild?: boolean;
  readonly authConfigPath?: string;
}

function parseVerifyCheckArgs(rawArgs: unknown): ParsedVerifyArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashbuddy_verify_check" must be a JSON object.');
  }
  assertAllowedKeys(
    rawArgs,
    new Set([
      'targetDir',
      'checkId',
      'ignoreRoutes',
      'noServer',
      'noBrowser',
      'forceBuild',
      'authConfigPath',
    ]),
    'crashbuddy_verify_check',
  );

  const targetDir = readRequiredString(rawArgs, 'targetDir', 'crashbuddy_verify_check');
  const rawCheckId = readRequiredString(rawArgs, 'checkId', 'crashbuddy_verify_check');
  if (rawCheckId.includes(',') || /\s/.test(rawCheckId)) {
    throw new Error(
      'Argument "checkId" for tool "crashbuddy_verify_check" must be a single exact check ID without commas or whitespace.',
    );
  }

  const rawIgnoreRoutes = readOptionalStringArray(rawArgs, 'ignoreRoutes', 'crashbuddy_verify_check');
  const ignoreRoutes =
    rawIgnoreRoutes !== undefined ? parseIgnoreRoutesOption(rawIgnoreRoutes) : undefined;
  const noServer = readOptionalBoolean(rawArgs, 'noServer', 'crashbuddy_verify_check');
  const noBrowser = readOptionalBoolean(rawArgs, 'noBrowser', 'crashbuddy_verify_check');
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', 'crashbuddy_verify_check');
  const authConfigPath = readOptionalString(rawArgs, 'authConfigPath', 'crashbuddy_verify_check');

  return {
    targetDir,
    checkId: rawCheckId,
    ...(ignoreRoutes !== undefined ? { ignoreRoutes } : {}),
    ...(noServer !== undefined ? { noServer } : {}),
    ...(noBrowser !== undefined ? { noBrowser } : {}),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
    ...(authConfigPath !== undefined ? { authConfigPath } : {}),
  };
}

function sanitizeDiscoveryPayload(discovery: DiscoveredProject): DiscoveredProject {
  return {
    rootDir: scrubMcpText(discovery.rootDir),
    isNextJs: discovery.isNextJs,
    ...(discovery.nextVersion !== undefined
      ? { nextVersion: scrubMcpText(discovery.nextVersion) }
      : {}),
    routerType: discovery.routerType,
    hasSrcDir: discovery.hasSrcDir,
    pageRoutes: discovery.pageRoutes.map((route) => ({
      urlPath: scrubMcpText(route.urlPath),
      filePath: scrubMcpText(route.filePath),
      router: route.router,
      isDynamic: route.isDynamic,
    })),
    apiRoutes: discovery.apiRoutes.map((apiRoute) => ({
      urlPath: scrubMcpText(apiRoute.urlPath),
      filePath: scrubMcpText(apiRoute.filePath),
      router: apiRoute.router,
      methods: apiRoute.methods,
    })),
    serverActionFiles: discovery.serverActionFiles.map((filePath) => scrubMcpText(filePath)),
    ...(discovery.proxyFile !== undefined
      ? { proxyFile: scrubMcpText(discovery.proxyFile) }
      : {}),
    ...(discovery.nextConfigFile !== undefined
      ? { nextConfigFile: scrubMcpText(discovery.nextConfigFile) }
      : {}),
    envFiles: discovery.envFiles.map((envFile) => ({
      filePath: scrubMcpText(envFile.filePath),
      keys: envFile.keys.map((keyName) => scrubMcpText(keyName)),
    })),
    stacks: discovery.stacks.map((stack) => ({
      id: scrubMcpText(stack.id),
      name: scrubMcpText(stack.name),
      language: scrubMcpText(stack.language),
      ...(stack.version !== undefined ? { version: scrubMcpText(stack.version) } : {}),
      evidenceFile: scrubMcpText(stack.evidenceFile),
    })),
    // The full file list is left out of tool output to keep the payload small for agents.
    projectFiles: [],
    projectFilesTruncated: discovery.projectFilesTruncated,
    issues: discovery.issues.map((issue) => ({
      path: scrubMcpText(issue.path),
      operation: issue.operation,
      code: sanitizeForTerminal(issue.code),
    })),
  };
}

function writeDiagnosticToStderr(message: string, auth?: AuthConfig): void {
  process.stderr.write(scrubMcpText(message, auth));
}

interface LoadedMcpAuth {
  readonly resolvedAuthConfigPath?: string;
  readonly auth?: AuthConfig;
}

async function loadMcpAuthConfig(
  resolvedDir: string,
  authConfigPath: string | undefined,
): Promise<LoadedMcpAuth> {
  if (authConfigPath === undefined) {
    return {};
  }

  const resolvedAuthConfigPath = resolve(resolvedDir, authConfigPath);
  try {
    const auth = await loadAndMergeAuthConfig({
      authConfigPath: resolvedAuthConfigPath,
      userAHeaders: [],
      userBHeaders: [],
      ownedRoutes: [],
    });
    return {
      resolvedAuthConfigPath,
      ...(auth !== undefined ? { auth } : {}),
    };
  } catch (authError: unknown) {
    const detail = authError instanceof Error ? authError.message : String(authError);
    const safePath = scrubMcpText(resolvedAuthConfigPath);
    const safeDetail = scrubMcpText(detail);
    if (safeDetail.includes(safePath)) {
      throw new Error(safeDetail, { cause: authError });
    }
    throw new Error(`Failed to load auth config "${safePath}": ${safeDetail}`, {
      cause: authError,
    });
  }
}

function formatMcpAuditCallResult(options: {
  readonly audit: AuditRunResult;
  readonly rerunContext: FixDossierRerunContext;
  readonly verifyCheckId?: string;
}): CallToolResult {
  const basePayload = buildJsonAuditReportPayload(options.audit, options.rerunContext.auth);
  const payload =
    options.verifyCheckId !== undefined
      ? {
          ...basePayload,
          checkId: options.verifyCheckId,
          result: basePayload.results[0] ?? null,
        }
      : basePayload;
  const dossier = formatFixDossier(options.audit, options.rerunContext);

  return {
    content: [
      { type: 'text', text: JSON.stringify(payload, null, 2) },
      { type: 'text', text: dossier },
    ],
  };
}

interface ToolExecutionContext {
  readonly signal: AbortSignal;
  readonly auditQueue: AuditExecutionQueue;
  readonly runAuditImpl: (options: AuditRunOptions) => Promise<AuditRunResult>;
  readonly trackActiveTask: <T>(task: Promise<T>) => Promise<T>;
  readonly issueStore: IssueStore;
  readonly onAuthLoaded?: (auth: AuthConfig | undefined) => void;
}

interface McpAuditToolInvocation {
  readonly targetDir: string;
  readonly url?: string;
  readonly onlyChecks?: readonly string[];
  readonly verifyCheckId?: string;
  readonly ignoreRoutes?: readonly string[];
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly forceBuild?: boolean;
  readonly authConfigPath?: string;
}

interface McpAuditRun {
  readonly audit: AuditRunResult;
  readonly settings: AuditSettings;
  readonly rerunContext: FixDossierRerunContext;
}

/**
 * The built-in checks plus the project's own crashbuddy.rules.json rules, so the tools accept
 * custom check ids the same way a full audit does. Rule file problems are reported by the audit.
 */
async function projectCheckPlugins(targetDir: string): Promise<readonly CheckPlugin[]> {
  const resolvedDir = await validateTargetDirectory(targetDir);
  const { plugins } = await loadProjectRules(resolvedDir);
  return [...DEFAULT_CHECK_PLUGINS, ...plugins];
}

/** Runs one audit through the queue and remembers its results for the issue tools. */
async function runMcpAudit(
  invocation: McpAuditToolInvocation,
  execCtx: ToolExecutionContext,
): Promise<McpAuditRun> {
  const resolvedDir = await validateTargetDirectory(invocation.targetDir);
  const { resolvedAuthConfigPath, auth } = await loadMcpAuthConfig(
    resolvedDir,
    invocation.authConfigPath,
  );
  execCtx.onAuthLoaded?.(auth);
  const writeAuditStderr = (message: string): void => {
    writeDiagnosticToStderr(message, auth);
  };

  const audit = await execCtx.trackActiveTask(
    execCtx.auditQueue.run(execCtx.signal, () =>
      execCtx.runAuditImpl({
        targetDir: resolvedDir,
        ...(invocation.url !== undefined ? { url: invocation.url } : {}),
        server: invocation.noServer !== true,
        browser: invocation.noBrowser !== true,
        ...(invocation.forceBuild !== undefined ? { forceBuild: invocation.forceBuild } : {}),
        ...(invocation.ignoreRoutes !== undefined
          ? { ignoreRoutes: invocation.ignoreRoutes }
          : {}),
        ...(invocation.onlyChecks !== undefined ? { onlyChecks: invocation.onlyChecks } : {}),
        ...(auth !== undefined ? { auth } : {}),
        // Enforce loopback-only safety for load checks triggered via MCP.
        allowRemoteLoad: false,
        signal: execCtx.signal,
        onLog: writeAuditStderr,
        onWarn: writeAuditStderr,
      }),
    ),
  );

  const settings: AuditSettings = {
    targetInput: invocation.targetDir,
    ...(invocation.url !== undefined ? { url: invocation.url } : {}),
    noServer: invocation.noServer === true,
    noBrowser: invocation.noBrowser === true,
    ...(invocation.ignoreRoutes !== undefined ? { ignoreRoutes: invocation.ignoreRoutes } : {}),
    ...(resolvedAuthConfigPath !== undefined ? { authConfigPath: resolvedAuthConfigPath } : {}),
    ...(auth !== undefined ? { auth } : {}),
  };
  execCtx.issueStore.record(resolvedDir, audit, settings, invocation.onlyChecks !== undefined);
  return { audit, settings, rerunContext: rerunContextOf(settings) };
}

async function executeMcpAuditTool(
  invocation: McpAuditToolInvocation,
  execCtx: ToolExecutionContext,
): Promise<CallToolResult> {
  const { audit, rerunContext } = await runMcpAudit(invocation, execCtx);
  return formatMcpAuditCallResult({
    audit,
    ...(invocation.verifyCheckId !== undefined ? { verifyCheckId: invocation.verifyCheckId } : {}),
    rerunContext,
  });
}

function jsonResult(payload: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

async function requireSnapshot(
  targetDir: string,
  execCtx: ToolExecutionContext,
): Promise<{ readonly resolvedDir: string; readonly snapshot: IssueSnapshot }> {
  const resolvedDir = await validateTargetDirectory(targetDir);
  const snapshot = execCtx.issueStore.snapshot(resolvedDir);
  if (snapshot === undefined) {
    throw new Error(
      'No audit results are stored for this project yet. Run crashbuddy_audit on it first, then try again.',
    );
  }
  return { resolvedDir, snapshot };
}

function requireIssue(snapshot: IssueSnapshot, issueId: string): ReturnType<typeof findIssue> {
  const issue = findIssue(snapshot, issueId);
  if (issue === undefined) {
    throw new Error(
      `There is no open issue "${sanitizeForTerminal(issueId)}" for this project. Call crashbuddy_list_issues to see the open ones.`,
    );
  }
  return issue;
}

async function verifyIssueFix(
  args: { readonly targetDir: string; readonly issueId: string; readonly forceBuild?: boolean },
  execCtx: ToolExecutionContext,
): Promise<CallToolResult> {
  const { snapshot: before } = await requireSnapshot(args.targetDir, execCtx);
  requireIssue(before, args.issueId);
  const plugins = await projectCheckPlugins(args.targetDir);
  selectCheckPlugins(plugins, [args.issueId]);

  const { settings } = before;
  // A rebuild only means something for Next.js projects that are started from source.
  const forceBuild =
    args.forceBuild ??
    (before.isNextJs &&
      !settings.noServer &&
      settings.url === undefined &&
      checkRequiresServer(args.issueId, plugins));
  const run = await runMcpAudit(
    {
      targetDir: settings.targetInput,
      onlyChecks: [args.issueId],
      forceBuild,
      noServer: settings.noServer,
      noBrowser: settings.noBrowser,
      ...(settings.url !== undefined ? { url: settings.url } : {}),
      ...(settings.ignoreRoutes !== undefined ? { ignoreRoutes: settings.ignoreRoutes } : {}),
      ...(settings.authConfigPath !== undefined ? { authConfigPath: settings.authConfigPath } : {}),
    },
    execCtx,
  );
  const { snapshot: after } = await requireSnapshot(args.targetDir, execCtx);
  return jsonResult(
    verifyFixPayload({
      issueId: args.issueId,
      before,
      after,
      ran: run.audit.results.find((result) => result.id === args.issueId),
    }),
  );
}

async function handleToolCall(
  name: string,
  rawArgs: unknown,
  execCtx: ToolExecutionContext,
): Promise<CallToolResult> {
  if (name === 'crashbuddy_discover') {
    const { targetDir } = parseDiscoverArgs(rawArgs);
    const resolvedDir = await validateTargetDirectory(targetDir);
    const discovery = await discoverProject(resolvedDir);
    const safeDiscovery = sanitizeDiscoveryPayload(discovery);
    return {
      content: [{ type: 'text', text: JSON.stringify(safeDiscovery, null, 2) }],
    };
  }

  if (name === 'crashbuddy_list_checks') {
    parseListChecksArgs(rawArgs);
    const catalog = getRegisteredCheckCatalog();
    return {
      content: [{ type: 'text', text: JSON.stringify({ checks: catalog }, null, 2) }],
    };
  }

  if (name === 'crashbuddy_audit') {
    const args = parseAuditArgs(rawArgs);
    if (args.onlyChecks !== undefined) {
      selectCheckPlugins(await projectCheckPlugins(args.targetDir), args.onlyChecks);
    }
    return executeMcpAuditTool(args, execCtx);
  }

  if (name === 'crashbuddy_verify_check') {
    const args = parseVerifyCheckArgs(rawArgs);
    const plugins = await projectCheckPlugins(args.targetDir);
    selectCheckPlugins(plugins, [args.checkId]);
    const effectiveForceBuild =
      args.forceBuild ?? (args.noServer !== true && checkRequiresServer(args.checkId, plugins));
    return executeMcpAuditTool(
      {
        targetDir: args.targetDir,
        onlyChecks: [args.checkId],
        verifyCheckId: args.checkId,
        forceBuild: effectiveForceBuild,
        ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
        ...(args.noServer !== undefined ? { noServer: args.noServer } : {}),
        ...(args.noBrowser !== undefined ? { noBrowser: args.noBrowser } : {}),
        ...(args.authConfigPath !== undefined ? { authConfigPath: args.authConfigPath } : {}),
      },
      execCtx,
    );
  }

  if (name === 'crashbuddy_list_issues') {
    const { targetDir, filter } = parseListIssuesArgs(rawArgs);
    const { snapshot } = await requireSnapshot(targetDir, execCtx);
    return jsonResult(listIssuesPayload(snapshot, filter));
  }

  if (name === 'crashbuddy_get_issue') {
    const args = parseIssueArgs(rawArgs, 'crashbuddy_get_issue');
    const { snapshot } = await requireSnapshot(args.targetDir, execCtx);
    return jsonResult(requireIssue(snapshot, args.issueId));
  }

  if (name === 'crashbuddy_verify_fix') {
    return verifyIssueFix(parseIssueArgs(rawArgs, 'crashbuddy_verify_fix'), execCtx);
  }

  throw new Error(`Unknown CrashBuddy MCP tool "${sanitizeForTerminal(name)}".`);
}

/**
 * Creates a configured CrashBuddy MCP Server instance with FIFO audit serialization and
 * disconnect/cancellation abort propagation to guarantee zero orphaned child processes.
 */
export function createCrashBuddyMcpServer(hooks?: CrashBuddyMcpServerHooks): Server {
  const shutdownController = new AbortController();
  const auditQueue = new AuditExecutionQueue();
  const issueStore = new IssueStore();
  const activeAuditTasks = new Set<Promise<unknown>>();
  const runAuditImpl = hooks?.runAuditImpl ?? runAudit;

  const trackActiveTask = <T>(task: Promise<T>): Promise<T> => {
    const settledTracker = task.then(
      () => undefined,
      () => undefined,
    );
    activeAuditTasks.add(settledTracker);
    void settledTracker.finally(() => {
      activeAuditTasks.delete(settledTracker);
    });
    return task;
  };

  const server = new Server(
    {
      name: 'crashbuddy',
      version: CRASHBUDDY_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'When fixing issues and re-testing with CrashBuddy, pass forceBuild: true to crashbuddy_audit (and crashbuddy_verify_check for server-dependent checks) after editing code so Next.js rebuilds instead of reusing a stale .next build. Static source-file checks (requiresServer: false in crashbuddy_list_checks) do not require a rebuild. After crashbuddy_audit, work through the findings with crashbuddy_list_issues, crashbuddy_get_issue (it returns a ready-to-paste fixPrompt) and crashbuddy_verify_fix.',
    },
  );

  const abortAllActiveWork = (reasonMessage: string): void => {
    if (!shutdownController.signal.aborted) {
      shutdownController.abort(new Error(reasonMessage));
    }
  };

  server.onclose = (): void => {
    abortAllActiveWork('MCP transport closed.');
  };

  const origServerClose = server.close.bind(server);
  server.close = async (): Promise<void> => {
    abortAllActiveWork('MCP server shutting down.');
    if (activeAuditTasks.size > 0) {
      await waitWithTimeout(
        Promise.allSettled(Array.from(activeAuditTasks)),
        MCP_SHUTDOWN_DRAIN_TIMEOUT_MS,
      );
    }
    await origServerClose();
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    hooks?.onRequestStart?.();
    try {
      return { tools: [...CRASHBUDDY_TOOLS] };
    } finally {
      hooks?.onRequestEnd?.();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    hooks?.onRequestStart?.();
    const toolName = request.params.name;
    const combinedSignal = AbortSignal.any([extra.signal, shutdownController.signal]);
    let activeAuth: AuthConfig | undefined;
    try {
      return await handleToolCall(toolName, request.params.arguments, {
        signal: combinedSignal,
        auditQueue,
        issueStore,
        runAuditImpl,
        trackActiveTask,
        onAuthLoaded: (auth) => {
          activeAuth = auth;
        },
      });
    } catch (toolError: unknown) {
      const detail = toolError instanceof Error ? toolError.message : String(toolError);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: scrubMcpText(detail, activeAuth),
          },
        ],
      };
    } finally {
      hooks?.onRequestEnd?.();
    }
  });

  return server;
}

export interface StdioStdoutGuard {
  /** Dedicated Writable bound exclusively to the original stdout write function for JSON-RPC frames. */
  readonly protocolStdout: Writable;
  /** Restores original process.stdout.write and console.* methods. */
  restore(): void;
}

/**
 * Isolates real stdout (fd 1) behind `protocolStdout` for MCP JSON-RPC frames while routing all
 * incidental `process.stdout.write` and `console.*` writes to `stderr` so framing can never break.
 */
export function installStdioStdoutGuard(
  targetStdout: Writable = process.stdout,
  targetStderr: Writable = process.stderr,
): StdioStdoutGuard {
  const origStdoutWrite = targetStdout.write.bind(targetStdout);
  const origStdoutWriteDescriptor = Object.getOwnPropertyDescriptor(targetStdout, 'write');
  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleDebug = console.debug;
  const origConsoleWarn = console.warn;
  const origConsoleDir = console.dir;
  const origConsoleTable = console.table;
  const origConsoleTrace = console.trace;

  const protocolStdout = new Writable({
    write(
      chunk: unknown,
      encoding: BufferEncoding,
      callback: (error?: Error | null) => void,
    ): void {
      const data =
        typeof chunk === 'string' || chunk instanceof Uint8Array
          ? chunk
          : Buffer.from(String(chunk), encoding);
      try {
        origStdoutWrite(data, (err?: Error | null) => {
          callback(err ?? null);
        });
      } catch (writeError: unknown) {
        callback(
          writeError instanceof Error
            ? writeError
            : new Error(String(writeError), { cause: writeError }),
        );
      }
    },
  });

  // Route ALL direct targetStdout.write and console.* calls to targetStderr while MCP owns stdout.
  targetStdout.write = targetStderr.write.bind(targetStderr);
  const stderrConsole = new Console({ stdout: targetStderr, stderr: targetStderr });
  console.log = stderrConsole.log.bind(stderrConsole);
  console.info = stderrConsole.info.bind(stderrConsole);
  console.debug = stderrConsole.debug.bind(stderrConsole);
  console.warn = stderrConsole.warn.bind(stderrConsole);
  console.dir = stderrConsole.dir.bind(stderrConsole);
  console.table = stderrConsole.table.bind(stderrConsole);
  console.trace = stderrConsole.trace.bind(stderrConsole);

  let restored = false;
  return {
    protocolStdout,
    restore(): void {
      if (restored) {
        return;
      }
      restored = true;
      if (origStdoutWriteDescriptor !== undefined) {
        Object.defineProperty(targetStdout, 'write', origStdoutWriteDescriptor);
      } else {
        Reflect.deleteProperty(targetStdout, 'write');
      }
      console.log = origConsoleLog;
      console.info = origConsoleInfo;
      console.debug = origConsoleDebug;
      console.warn = origConsoleWarn;
      console.dir = origConsoleDir;
      console.table = origConsoleTable;
      console.trace = origConsoleTrace;
    },
  };
}

/**
 * Starts the local CrashBuddy MCP server over stdio. Reserving raw fd 1 exclusively for
 * `StdioServerTransport` via a dedicated Writable stream guarantees that neither `console.*`
 * nor accidental `process.stdout.write` calls can ever corrupt JSON-RPC framing.
 */
export async function runStdioMcpServer(): Promise<void> {
  const stdoutGuard = installStdioStdoutGuard();
  const { protocolStdout } = stdoutGuard;

  let activeRequests = 0;
  let stdinClosed = false;
  let closePromise: Promise<void> | undefined;
  let resolveDone: (() => void) | undefined;
  const donePromise = new Promise<void>((res) => {
    resolveDone = res;
  });

  const server = createCrashBuddyMcpServer({
    onRequestStart: () => {
      activeRequests += 1;
    },
    onRequestEnd: () => {
      activeRequests = Math.max(0, activeRequests - 1);
      maybeShutdownAfterStdinClose();
    },
  });

  const shutdown = (): Promise<void> => {
    if (closePromise !== undefined) {
      return closePromise;
    }
    closePromise = (async () => {
      try {
        await server.close();
      } catch (closeError: unknown) {
        const detail = closeError instanceof Error ? closeError.message : String(closeError);
        process.stderr.write(`Warning: failed closing MCP server: ${scrubMcpText(detail)}\n`);
      } finally {
        resolveDone?.();
      }
    })();
    return closePromise;
  };

  function maybeShutdownAfterStdinClose(): void {
    if (stdinClosed && activeRequests === 0) {
      setImmediate(() => {
        if (stdinClosed && activeRequests === 0) {
          void shutdown();
        }
      });
    }
  }

  const transport = new StdioServerTransport(process.stdin, protocolStdout);

  const onSignal = (): void => {
    void shutdown();
  };

  const onStdinEnd = (): void => {
    stdinClosed = true;
    maybeShutdownAfterStdinClose();
  };

  const onStdoutError = (error: Error): void => {
    process.stderr.write(`MCP stdout error: ${scrubMcpText(error.message)}\n`);
    void shutdown();
  };

  const onStdoutClose = (): void => {
    void shutdown();
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinEnd);
  process.stdout.on('error', onStdoutError);
  process.stdout.once('close', onStdoutClose);
  protocolStdout.on('error', onStdoutError);

  try {
    await server.connect(transport);

    const prevOnClose = server.onclose;
    server.onclose = (): void => {
      prevOnClose?.();
      void shutdown();
    };

    const prevTransportError = transport.onerror;
    transport.onerror = (error: Error): void => {
      prevTransportError?.(error);
      process.stderr.write(`MCP transport error: ${scrubMcpText(error.message)}\n`);
    };

    await donePromise;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinEnd);
    process.stdout.off('error', onStdoutError);
    process.stdout.off('close', onStdoutClose);
    protocolStdout.off('error', onStdoutError);
    stdoutGuard.restore();
  }
}
