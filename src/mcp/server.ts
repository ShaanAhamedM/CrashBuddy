import { resolve } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import { getRegisteredCheckCatalog } from '../checks/catalog.js';
import { parseHttpBaseUrl } from '../checks/http-probe.js';
import { parseIgnoreRoutesOption } from '../checks/route-filter.js';
import { parseOnlyCheckIds, runAudit } from '../core/audit-runner.js';
import { formatFixDossier, formatJsonAuditReport } from '../core/format-dossier.js';
import { sanitizeForTerminal } from '../core/terminal-text.js';
import { discoverNextJsProject } from '../discovery/nextjs.js';
import type { DiscoveredProject } from '../types/discovery.js';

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
      'Run CrashTest security, load (loopback-only), chaos, and browser audits against a Next.js project and return structured JSON findings plus a Markdown Fix Dossier.',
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
          description: 'Force a fresh Next.js production build before launching.',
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
      'Re-run a single CrashTest check ID against a target directory to quickly verify a fix and return structured JSON plus a Markdown Fix Dossier.',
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
          description: 'Force a fresh Next.js production build before launching.',
        },
      },
      required: ['targetDir', 'checkId'],
      additionalProperties: false,
    },
  },
];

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
  const onlyChecks = rawOnlyChecks !== undefined ? parseOnlyCheckIds(rawOnlyChecks) : undefined;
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
  const parsedIds = parseOnlyCheckIds([rawCheckId]);
  if (parsedIds.length !== 1 || parsedIds[0] === undefined) {
    throw new Error('Argument "checkId" for tool "crashtest_verify_check" must specify one check ID.');
  }
  const rawIgnoreRoutes = readOptionalStringArray(rawArgs, 'ignoreRoutes', 'crashtest_verify_check');
  const ignoreRoutes =
    rawIgnoreRoutes !== undefined ? parseIgnoreRoutesOption(rawIgnoreRoutes) : undefined;
  const noServer = readOptionalBoolean(rawArgs, 'noServer', 'crashtest_verify_check');
  const noBrowser = readOptionalBoolean(rawArgs, 'noBrowser', 'crashtest_verify_check');
  const forceBuild = readOptionalBoolean(rawArgs, 'forceBuild', 'crashtest_verify_check');

  return {
    targetDir,
    checkId: parsedIds[0],
    ...(ignoreRoutes !== undefined ? { ignoreRoutes } : {}),
    ...(noServer !== undefined ? { noServer } : {}),
    ...(noBrowser !== undefined ? { noBrowser } : {}),
    ...(forceBuild !== undefined ? { forceBuild } : {}),
  };
}

function sanitizeDiscoveryPayload(discovery: DiscoveredProject): DiscoveredProject {
  return {
    rootDir: redactSecretsInText(discovery.rootDir),
    isNextJs: discovery.isNextJs,
    ...(discovery.nextVersion !== undefined
      ? { nextVersion: redactSecretsInText(discovery.nextVersion) }
      : {}),
    routerType: discovery.routerType,
    hasSrcDir: discovery.hasSrcDir,
    pageRoutes: discovery.pageRoutes.map((route) => ({
      urlPath: sanitizeForTerminal(route.urlPath),
      filePath: sanitizeForTerminal(route.filePath),
      router: route.router,
      isDynamic: route.isDynamic,
    })),
    apiRoutes: discovery.apiRoutes.map((apiRoute) => ({
      urlPath: sanitizeForTerminal(apiRoute.urlPath),
      filePath: sanitizeForTerminal(apiRoute.filePath),
      router: apiRoute.router,
      methods: apiRoute.methods,
    })),
    serverActionFiles: discovery.serverActionFiles.map((filePath) => sanitizeForTerminal(filePath)),
    ...(discovery.proxyFile !== undefined
      ? { proxyFile: sanitizeForTerminal(discovery.proxyFile) }
      : {}),
    ...(discovery.nextConfigFile !== undefined
      ? { nextConfigFile: sanitizeForTerminal(discovery.nextConfigFile) }
      : {}),
    envFiles: discovery.envFiles.map((envFile) => ({
      filePath: sanitizeForTerminal(envFile.filePath),
      keys: envFile.keys.map((keyName) => sanitizeForTerminal(keyName)),
    })),
    issues: discovery.issues.map((issue) => ({
      path: sanitizeForTerminal(issue.path),
      operation: issue.operation,
      code: sanitizeForTerminal(issue.code),
    })),
  };
}

function writeDiagnosticToStderr(message: string): void {
  const sanitized = message
    .split('\n')
    .map((line) => redactSecretsInText(line))
    .join('\n');
  process.stderr.write(sanitized);
}

async function handleToolCall(
  name: string,
  rawArgs: unknown,
): Promise<CallToolResult> {
  if (name === 'crashtest_discover') {
    const { targetDir } = parseDiscoverArgs(rawArgs);
    const discovery = await discoverNextJsProject(resolve(targetDir));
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
    const audit = await runAudit({
      targetDir: args.targetDir,
      ...(args.url !== undefined ? { url: args.url } : {}),
      server: args.noServer !== true,
      browser: args.noBrowser !== true,
      ...(args.forceBuild !== undefined ? { forceBuild: args.forceBuild } : {}),
      ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
      ...(args.onlyChecks !== undefined ? { onlyChecks: args.onlyChecks } : {}),
      // Enforce loopback-only safety for load checks triggered via MCP.
      allowRemoteLoad: false,
      onLog: writeDiagnosticToStderr,
      onWarn: writeDiagnosticToStderr,
    });

    const jsonReport = formatJsonAuditReport(audit);
    const dossier = formatFixDossier(audit, {
      targetInput: args.targetDir,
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
    const audit = await runAudit({
      targetDir: args.targetDir,
      server: args.noServer !== true,
      browser: args.noBrowser !== true,
      ...(args.forceBuild !== undefined ? { forceBuild: args.forceBuild } : {}),
      ...(args.ignoreRoutes !== undefined ? { ignoreRoutes: args.ignoreRoutes } : {}),
      onlyChecks: [args.checkId],
      allowRemoteLoad: false,
      onLog: writeDiagnosticToStderr,
      onWarn: writeDiagnosticToStderr,
    });

    const summaryPayload = {
      targetPath: redactSecretsInText(audit.targetPath),
      ...(audit.effectiveUrl !== undefined
        ? { effectiveUrl: redactSecretsInText(audit.effectiveUrl) }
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
 * Creates a configured CrashTest MCP Server instance ready to attach to any MCP Transport.
 */
export function createCrashTestMcpServer(hooks?: {
  readonly onRequestStart?: () => void;
  readonly onRequestEnd?: () => void;
}): Server {
  const server = new Server(
    {
      name: 'crashtest',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    hooks?.onRequestStart?.();
    try {
      return { tools: [...CRASHTEST_TOOLS] };
    } finally {
      hooks?.onRequestEnd?.();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    hooks?.onRequestStart?.();
    const toolName = request.params.name;
    try {
      return await handleToolCall(toolName, request.params.arguments);
    } catch (toolError: unknown) {
      const detail = toolError instanceof Error ? toolError.message : String(toolError);
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: redactSecretsInText(detail),
          },
        ],
      };
    } finally {
      hooks?.onRequestEnd?.();
    }
  });

  return server;
}

/**
 * Starts the local CrashTest MCP server over stdio, routing all console logs strictly to stderr
 * so stdout stays exclusively reserved for JSON-RPC frames.
 */
export async function runStdioMcpServer(): Promise<void> {
  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleDebug = console.debug;
  const origConsoleWarn = console.warn;

  console.log = (...args: readonly unknown[]): void => {
    console.error(...args);
  };
  console.info = (...args: readonly unknown[]): void => {
    console.error(...args);
  };
  console.debug = (...args: readonly unknown[]): void => {
    console.error(...args);
  };
  console.warn = (...args: readonly unknown[]): void => {
    console.error(...args);
  };

  let activeRequests = 0;
  let stdinClosed = false;
  let closePromise: Promise<void> | undefined;
  let resolveDone: (() => void) | undefined;
  const donePromise = new Promise<void>((res) => {
    resolveDone = res;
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
        process.stderr.write(`Warning: failed closing MCP server: ${sanitizeForTerminal(detail)}\n`);
      } finally {
        resolveDone?.();
      }
    })();
    return closePromise;
  };

  const maybeShutdownAfterStdinClose = (): void => {
    if (stdinClosed && activeRequests === 0) {
      setImmediate(() => {
        if (stdinClosed && activeRequests === 0) {
          void shutdown();
        }
      });
    }
  };

  const server = createCrashTestMcpServer({
    onRequestStart: () => {
      activeRequests += 1;
    },
    onRequestEnd: () => {
      activeRequests = Math.max(0, activeRequests - 1);
      maybeShutdownAfterStdinClose();
    },
  });

  const transport = new StdioServerTransport();

  const onSignal = (): void => {
    void shutdown();
  };

  const onStdinEnd = (): void => {
    stdinClosed = true;
    maybeShutdownAfterStdinClose();
  };

  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  process.once('SIGHUP', onSignal);
  process.stdin.once('end', onStdinEnd);
  process.stdin.once('close', onStdinEnd);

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
      process.stderr.write(
        `MCP transport error: ${redactSecretsInText(error.message)}\n`,
      );
    };

    await donePromise;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    process.off('SIGHUP', onSignal);
    process.stdin.off('end', onStdinEnd);
    process.stdin.off('close', onStdinEnd);
    console.log = origConsoleLog;
    console.info = origConsoleInfo;
    console.debug = origConsoleDebug;
    console.warn = origConsoleWarn;
  }
}
