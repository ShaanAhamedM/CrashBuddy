import { Console } from 'node:console';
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
import {
  parseOnlyCheckIds,
  runAudit,
  selectCheckPlugins,
  validateTargetDirectory,
  type AuditRunOptions,
  type AuditRunResult,
} from '../core/audit-runner.js';
import { redactAuthSecretsFromText } from '../core/auth-config.js';
import { formatFixDossier, formatJsonAuditReport } from '../core/format-dossier.js';
import { sanitizeForTerminal } from '../core/terminal-text.js';
import { discoverNextJsProject } from '../discovery/nextjs.js';
import { waitWithTimeout } from '../harness/process-tree.js';
import type { DiscoveredProject } from '../types/discovery.js';

const MCP_SHUTDOWN_DRAIN_TIMEOUT_MS = 3_000;

const CRASHTEST_TOOLS: readonly Tool[] = [
  {
    name: 'crashtest_discover',
    description:
      'Discover routes, API endpoints, HTTP methods, Server Actions, proxy/middleware, and env variable key names (never secret values) in a Next.js repository.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the Next.js target repository directory.',
        },
      },
      required: ['targetDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashtest_list_checks',
    description: 'List all registered CrashTest audit check IDs, names, categories, and descriptions.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'crashtest_audit',
    description:
      'Run CrashTest security, load (loopback-only), chaos, and browser audits against a Next.js project and return structured JSON findings plus a Markdown Fix Dossier. Because CrashTest skips "next build" when .next/BUILD_ID already exists, always pass forceBuild: true when re-running after editing code.',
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
          description: 'Skip starting a local Next.js production server.',
        },
        noBrowser: {
          type: 'boolean',
          description: 'Skip headless Chromium browser checks.',
        },
        forceBuild: {
          type: 'boolean',
          description:
            'Force a fresh Next.js production build before launching. CrashTest skips "next build" when .next/BUILD_ID already exists, so you must set forceBuild: true after editing code to audit your changes (not needed for static-only checks).',
        },
        url: {
          type: 'string',
          description: 'Optional running http:// or https:// target URL to probe instead of starting a local server.',
        },
      },
      required: ['targetDir'],
      additionalProperties: false,
    },
  },
  {
    name: 'crashtest_verify_check',
    description:
      'Re-run a single CrashTest check ID against a target directory to verify a fix and return structured JSON plus a Markdown Fix Dossier. Pass forceBuild: true after editing code so Next.js rebuilds instead of auditing a stale .next build; for checks that require a running server, forceBuild defaults to true automatically unless forceBuild: false is explicitly set.',
    inputSchema: {
      type: 'object',
      properties: {
        targetDir: {
          type: 'string',
          description: 'Path to the target repository directory.',
        },
        checkId: {
          type: 'string',
          description: 'Exact CrashTest check ID to run (e.g., "config/leaked-client-secrets").',
        },
        ignoreRoutes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional route paths or trailing-wildcard prefixes to exclude from runtime probes.',
        },
        noServer: {
          type: 'boolean',
          description: 'Skip starting a local Next.js production server.',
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
      },
      required: ['targetDir', 'checkId'],
      additionalProperties: false,
    },
  },
];

export interface CrashTestMcpServerHooks {
  readonly onRequestStart?: () => void;
  readonly onRequestEnd?: () => void;
  readonly runAuditImpl?: (options: AuditRunOptions) => Promise<AuditRunResult>;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function scrubMcpText(text: string): string {
  return text
    .split('\n')
    .map((line) => redactAuthSecretsFromText(redactSecretsInText(line)))
    .join('\n');
}

function createAbortError(signal: AbortSignal, fallbackMessage: string): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== '' ? reason : fallbackMessage,
  );
}

/**
 * Abort-aware FIFO serialization queue ensuring concurrent `crashtest_audit` /
 * `crashtest_verify_check` calls never race over `.next/` builds, local server ports,
 * or duplicate Chromium processes.
 */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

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
    throw new Error('Arguments for "crashtest_discover" must be a JSON object.');
  }
  assertAllowedKeys(rawArgs, new Set(['targetDir']), 'crashtest_discover');
  return {
    targetDir: readRequiredString(rawArgs, 'targetDir', 'crashtest_discover'),
  };
}

function parseListChecksArgs(rawArgs: unknown): void {
  if (rawArgs === undefined) {
    return;
  }
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashtest_list_checks" must be an empty JSON object.');
  }
  assertAllowedKeys(rawArgs, new Set<string>(), 'crashtest_list_checks');
}

interface ParsedAuditArgs {
  readonly targetDir: string;
  readonly onlyChecks?: readonly string[];
  readonly ignoreRoutes?: readonly string[];
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly forceBuild?: boolean;
  readonly url?: string;
}

function parseAuditArgs(rawArgs: unknown): ParsedAuditArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashtest_audit" must be a JSON object.');
  }
  assertAllowedKeys(
    rawArgs,
    new Set(['targetDir', 'onlyChecks', 'ignoreRoutes', 'noServer', 'noBrowser', 'forceBuild', 'url']),
    'crashtest_audit',
  );

  const targetDir = readRequiredString(rawArgs, 'targetDir', 'crashtest_audit');
  const rawOnlyChecks = readOptionalStringArray(rawArgs, 'onlyChecks', 'crashtest_audit');
  let onlyChecks: readonly string[] | undefined;
  if (rawOnlyChecks !== undefined) {
    if (rawOnlyChecks.length === 0) {
      throw new Error(
        'Optional argument "onlyChecks" for tool "crashtest_audit" must contain at least one check ID when provided.',
      );
    }
    onlyChecks = parseOnlyCheckIds(rawOnlyChecks);
    selectCheckPlugins(DEFAULT_CHECK_PLUGINS, onlyChecks);
  }
  const rawIgnoreRoutes = readOptionalStringArray(rawArgs, 'ignoreRoutes', 'crashtest_audit');
  const ignoreRoutes =
    rawIgnoreRoutes !== undefined ? parseIgnoreRoutesOption(rawIgnoreRoutes) : undefined;
  const noServer = readOptionalBoolean(rawArgs, 'noServer', 'crashtest_audit');
  const noBrowser = readOptionalBoolean(rawArgs, 'noBrowser', 'crashtest_audit');
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', 'crashtest_audit');
  const url = readOptionalString(rawArgs, 'url', 'crashtest_audit');
  if (url !== undefined) {
    parseHttpBaseUrl(url);
  }

  return {
    targetDir,
    ...(onlyChecks !== undefined ? { onlyChecks } : {}),
    ...(ignoreRoutes !== undefined ? { ignoreRoutes } : {}),
    ...(noServer !== undefined ? { noServer } : {}),
    ...(noBrowser !== undefined ? { noBrowser } : {}),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

interface ParsedVerifyArgs {
  readonly targetDir: string;
  readonly checkId: string;
  readonly ignoreRoutes?: readonly string[];
  readonly noServer?: boolean;
  readonly noBrowser?: boolean;
  readonly forceBuild?: boolean;
}

function parseVerifyCheckArgs(rawArgs: unknown): ParsedVerifyArgs {
  if (!isPlainObject(rawArgs)) {
    throw new Error('Arguments for "crashtest_verify_check" must be a JSON object.');
  }
  assertAllowedKeys(
    rawArgs,
    new Set(['targetDir', 'checkId', 'ignoreRoutes', 'noServer', 'noBrowser', 'forceBuild']),
    'crashtest_verify_check',
  );

  const targetDir = readRequiredString(rawArgs, 'targetDir', 'crashtest_verify_check');
  const rawCheckId = readRequiredString(rawArgs, 'checkId', 'crashtest_verify_check');
  if (rawCheckId.includes(',') || /\s/.test(rawCheckId)) {
    throw new Error(
      'Argument "checkId" for tool "crashtest_verify_check" must be a single exact check ID without commas or whitespace.',
    );
  }
  selectCheckPlugins(DEFAULT_CHECK_PLUGINS, [rawCheckId]);

  const rawIgnoreRoutes = readOptionalStringArray(rawArgs, 'ignoreRoutes', 'crashtest_verify_check');
  const ignoreRoutes =
    rawIgnoreRoutes !== undefined ? parseIgnoreRoutesOption(rawIgnoreRoutes) : undefined;
  const noServer = readOptionalBoolean(rawArgs, 'noServer', 'crashtest_verify_check');
  const noBrowser = readOptionalBoolean(rawArgs, 'noBrowser', 'crashtest_verify_check');
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', 'crashtest_verify_check');

  return {
    targetDir,
    checkId: rawCheckId,
    ...(ignoreRoutes !== undefined ? { ignoreRoutes } : {}),
    ...(noServer !== undefined ? { noServer } : {}),
    ...(noBrowser !== undefined ? { noBrowser } : {}),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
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
    issues: discovery.issues.map((issue) => ({
      path: scrubMcpText(issue.path),
      operation: issue.operation,
      code: sanitizeForTerminal(issue.code),
    })),
  };
}

function writeDiagnosticToStderr(message: string): void {
  process.stderr.write(scrubMcpText(message));
}

interface ToolExecutionContext {
  readonly signal: AbortSignal;
  readonly auditQueue: AuditExecutionQueue;
  readonly runAuditImpl: (options: AuditRunOptions) => Promise<AuditRunResult>;
  readonly trackActiveTask: <T>(task: Promise<T>) => Promise<T>;
}

async function handleToolCall(
  name: string,
  rawArgs: unknown,
  execCtx: ToolExecutionContext,
): Promise<CallToolResult> {
  if (name === 'crashtest_discover') {
    const { targetDir } = parseDiscoverArgs(rawArgs);
    const resolvedDir = await validateTargetDirectory(targetDir);
    const discovery = await discoverNextJsProject(resolvedDir);
    const safeDiscovery = sanitizeDiscoveryPayload(discovery);
    return {
      content: [{ type: 'text', text: JSON.stringify(safeDiscovery, null, 2) }],
    };
  }

  if (name === 'crashtest_list_checks') {
    parseListChecksArgs(rawArgs);
    const catalog = getRegisteredCheckCatalog();
    return {
      content: [{ type: 'text', text: JSON.stringify({ checks: catalog }, null, 2) }],
    };
  }

  if (name === 'crashtest_audit') {
    const args = parseAuditArgs(rawArgs);
    const resolvedDir = await validateTargetDirectory(args.targetDir);

    const audit = await execCtx.trackActiveTask(
      execCtx.auditQueue.run(execCtx.signal, () =>
        execCtx.runAuditImpl({
          targetDir: resolvedDir,
          ...(args.url !== undefined ? { url: args.url } : {}),
          server: args.noServer !== true,
          browser: args.noBrowser !== true,
          ...(args.forceBuild !== undefined ? { forceBuild: args.forceBuild } : {}),
          ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
          ...(args.onlyChecks !== undefined ? { onlyChecks: args.onlyChecks } : {}),
          // Enforce loopback-only safety for load checks triggered via MCP.
          allowRemoteLoad: false,
          signal: execCtx.signal,
          onLog: writeDiagnosticToStderr,
          onWarn: writeDiagnosticToStderr,
        }),
      ),
    );

    const jsonReport = formatJsonAuditReport(audit);
    const dossier = formatFixDossier(audit, {
      targetInput: args.targetDir,
      ...(args.url !== undefined ? { url: args.url } : {}),
      noServer: args.noServer === true,
      noBrowser: args.noBrowser === true,
      ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
    });

    return {
      content: [
        { type: 'text', text: jsonReport.trimEnd() },
        { type: 'text', text: dossier },
      ],
    };
  }

  if (name === 'crashtest_verify_check') {
    const args = parseVerifyCheckArgs(rawArgs);
    const resolvedDir = await validateTargetDirectory(args.targetDir);
    const effectiveForceBuild =
      args.forceBuild ?? (args.noServer !== true && checkRequiresServer(args.checkId));

    const audit = await execCtx.trackActiveTask(
      execCtx.auditQueue.run(execCtx.signal, () =>
        execCtx.runAuditImpl({
          targetDir: resolvedDir,
          server: args.noServer !== true,
          browser: args.noBrowser !== true,
          forceBuild: effectiveForceBuild,
          ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
          onlyChecks: [args.checkId],
          allowRemoteLoad: false,
          signal: execCtx.signal,
          onLog: writeDiagnosticToStderr,
          onWarn: writeDiagnosticToStderr,
        }),
      ),
    );

    const summaryPayload = {
      targetPath: scrubMcpText(audit.targetPath),
      ...(audit.effectiveUrl !== undefined
        ? { effectiveUrl: scrubMcpText(audit.effectiveUrl) }
        : {}),
      checkId: args.checkId,
      launchGate: audit.launchGatePassed ? 'PASS' : 'FAIL',
      cleanupFailed: audit.cleanupFailed,
      durationMs: audit.durationMs,
      result: audit.results[0] ?? null,
    };

    const dossier = formatFixDossier(audit, {
      targetInput: args.targetDir,
      noServer: args.noServer === true,
      noBrowser: args.noBrowser === true,
      ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
    });

    return {
      content: [
        { type: 'text', text: JSON.stringify(summaryPayload, null, 2) },
        { type: 'text', text: dossier },
      ],
    };
  }

  throw new Error(`Unknown CrashTest MCP tool "${sanitizeForTerminal(name)}".`);
}

/**
 * Creates a configured CrashTest MCP Server instance with FIFO audit serialization and
 * disconnect/cancellation abort propagation to guarantee zero orphaned child processes.
 */
export function createCrashTestMcpServer(hooks?: CrashTestMcpServerHooks): Server {
  const shutdownController = new AbortController();
  const auditQueue = new AuditExecutionQueue();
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
      name: 'crashtest',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
      instructions:
        'When fixing issues and re-testing with CrashTest, pass forceBuild: true to crashtest_audit (and crashtest_verify_check for server-dependent checks) after editing code so Next.js rebuilds instead of reusing a stale .next build. Static source-file checks (requiresServer: false in crashtest_list_checks) do not require a rebuild.',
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
      return { tools: [...CRASHTEST_TOOLS] };
    } finally {
      hooks?.onRequestEnd?.();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    hooks?.onRequestStart?.();
    const toolName = request.params.name;
    const combinedSignal = AbortSignal.any([extra.signal, shutdownController.signal]);
    try {
      return await handleToolCall(toolName, request.params.arguments, {
        signal: combinedSignal,
        auditQueue,
        runAuditImpl,
        trackActiveTask,
      });
    } catch (toolError: unknown) {
      const detail = toolError instanceof Error ? toolError.message : String(toolError);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: scrubMcpText(detail),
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
 * Starts the local CrashTest MCP server over stdio. Reserving raw fd 1 exclusively for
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

  const server = createCrashTestMcpServer({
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
