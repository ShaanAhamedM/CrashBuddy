import { Command, InvalidArgumentError, Option } from 'commander';
import { redactSecretsInText } from './checks/browser/secret-scanner.js';
import { formatCheckCatalog, getRegisteredCheckCatalog } from './checks/catalog.js';
import { parseHttpBaseUrl } from './checks/http-probe.js';
import { parseIgnoreRoutesOption } from './checks/route-filter.js';
import { parseOnlyCheckIds, runAudit, type AuditRunResult } from './core/audit-runner.js';
import { loadAndMergeAuthConfig, redactAuthSecretsFromText } from './core/auth-config.js';
import { buildBadgePayload, writeBadgeFile } from './core/badge.js';
import { DEFAULT_RUN_MODE, RUN_MODE_SUMMARY, RUN_MODES, type RunMode } from './core/run-modes.js';
import {
  buildJsonAuditReportPayload,
  formatFixDossier,
  formatJsonAuditReport,
  validateDossierFilePath,
  writeFixDossier,
} from './core/format-dossier.js';
import { formatAuditReport } from './core/format-report.js';
import { isEntryPoint } from './core/is-entry-point.js';
import { sanitizeForTerminal } from './core/terminal-text.js';
import { CRASHBUDDY_VERSION } from './core/version.js';
import {
  DEFAULT_CAGE_MEMORY_MB,
  MAX_CAGE_MEMORY_MB,
  MIN_CAGE_MEMORY_MB,
  validateCageMemoryLimitMb,
} from './harness/cage-controller.js';
import { runStdioMcpServer } from './mcp/server.js';
import type { AuthConfig } from './types/auth.js';
import { askProjectPath } from './ui/prompt.js';
import { createScreenSession } from './ui/screen-session.js';
import { REPORT_STYLES, type ReportStyle, type SavedFileInfo } from './ui/view-model.js';

interface RunCommandOptions {
  readonly url?: string;
  readonly server: boolean;
  readonly browser: boolean;
  readonly cage: boolean;
  readonly cageMemoryMb?: number;
  readonly forceBuild?: boolean;
  readonly port?: number;
  readonly ignoreRoutes: readonly string[];
  readonly only: readonly string[];
  readonly allowRemoteLoad?: boolean;
  readonly online?: boolean;
  readonly mode: RunMode;
  readonly json?: boolean;
  readonly plain?: boolean;
  readonly report: ReportStyle;
  readonly dossier?: string;
  readonly badge?: string;
  readonly authConfig?: string;
  readonly userAHeader: readonly string[];
  readonly userBHeader: readonly string[];
  readonly ownedRoute: readonly string[];
}

function parseCageMemoryMbOption(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidArgumentError(
      `--cage-memory-mb must be an integer between ${MIN_CAGE_MEMORY_MB} and ${MAX_CAGE_MEMORY_MB}.`,
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_CAGE_MEMORY_MB || parsed > MAX_CAGE_MEMORY_MB) {
    throw new InvalidArgumentError(
      `--cage-memory-mb must be an integer between ${MIN_CAGE_MEMORY_MB} and ${MAX_CAGE_MEMORY_MB}.`,
    );
  }
  return validateCageMemoryLimitMb(parsed);
}

function parsePortOption(value: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new InvalidArgumentError('Port must be an integer between 1 and 65535.');
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new InvalidArgumentError('Port must be an integer between 1 and 65535.');
  }
  return parsed;
}

function parseUrlOption(value: string): string {
  const trimmed = value.trim();
  try {
    parseHttpBaseUrl(trimmed);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidArgumentError(redactAuthSecretsFromText(redactSecretsInText(detail)));
  }
  return trimmed;
}

function collectIgnoreRoutes(value: string, previous: readonly string[]): readonly string[] {
  try {
    return parseIgnoreRoutesOption([...previous, value]);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidArgumentError(detail);
  }
}

function collectOnlyChecks(value: string, previous: readonly string[]): readonly string[] {
  try {
    return parseOnlyCheckIds([...previous, value]);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidArgumentError(detail);
  }
}

function collectRepeatedOption(value: string, previous: readonly string[]): readonly string[] {
  return [...previous, value];
}

/**
 * Temporarily redirects all stdout-writing `console.*` methods to `stderr` so `--json` mode
 * can never be corrupted by incidental console logging from dependencies or checks.
 */
async function withConsoleRedirectedToStderr<T>(fn: () => Promise<T>): Promise<T> {
  const origLog = console.log;
  const origInfo = console.info;
  const origDebug = console.debug;
  const origWarn = console.warn;
  const origDir = console.dir;
  const origTable = console.table;
  const origTrace = console.trace;

  const toStderr = (...args: readonly unknown[]): void => {
    console.error(...args);
  };

  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  console.warn = toStderr;
  console.dir = (item?: unknown): void => {
    console.error(item);
  };
  console.table = (tabularData?: unknown): void => {
    console.error(tabularData);
  };
  console.trace = toStderr;

  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.debug = origDebug;
    console.warn = origWarn;
    console.dir = origDir;
    console.table = origTable;
    console.trace = origTrace;
  }
}

/** Shown at the start of every `run`: CrashBuddy sends hostile traffic, so only point it at your own project. */
export const OWNERSHIP_NOTICE =
  'CrashBuddy stress-tests and attacks the project you point it at. Only run it on projects you own or have permission to test.\n\n';

export function createCli(): Command {
  const program = new Command();

  const redactedOutputConfig = {
    writeErr: (str: string): void => {
      const safe = str
        .split('\n')
        .map((line) => redactAuthSecretsFromText(redactSecretsInText(line)))
        .join('\n');
      process.stderr.write(safe);
    },
  };

  program
    .name('crashbuddy')
    .description(
      'Launch-readiness auditing, load-testing, and chaos CLI for web apps on any stack',
    )
    .version(CRASHBUDDY_VERSION)
    .configureOutput(redactedOutputConfig);

  program
    .command('list')
    .description('List all registered CrashBuddy check IDs, categories, and descriptions')
    .configureOutput(redactedOutputConfig)
    .action(() => {
      process.stdout.write(`${formatCheckCatalog(getRegisteredCheckCatalog())}\n`);
    });

  program
    .command('mcp')
    .description('Start the local CrashBuddy Model Context Protocol (MCP) server over stdio')
    .configureOutput(redactedOutputConfig)
    .action(async () => {
      await runStdioMcpServer();
    });

  program
    .command('run')
    .description('Execute registered CrashBuddy checks against a target project')
    .configureOutput(redactedOutputConfig)
    .argument('[target]', 'Path to the project folder (asks you when left out in a terminal)')
    .option(
      '-u, --url <url>',
      'Optional running local or preview application URL (http:// or https://)',
      parseUrlOption,
    )
    .option('--no-server', 'Skip starting your app locally')
    .option('--force-build', 'Force a fresh next build before starting the server')
    .option('-p, --port <number>', 'Explicit local port for your app', parsePortOption)
    .option(
      '--ignore-routes <paths>',
      'Comma-separated route paths or trailing prefixes (e.g., /api/reset,/api/internal/*) excluded from runtime probes',
      collectIgnoreRoutes,
      [],
    )
    .option(
      '--only <check-ids>',
      'Comma-separated or repeatable check IDs to run (e.g., auth/idor-cross-account,chaos/malformed-json-stack-leak)',
      collectOnlyChecks,
      [],
    )
    .option(
      '--allow-remote-load',
      'Allow load, concurrency, and large-payload checks against non-loopback URLs',
    )
    .addOption(
      new Option(
        '--mode <mode>',
        `How hard to test: ${RUN_MODES.map((name) => `${name} (${RUN_MODE_SUMMARY[name]})`).join('; ')}`,
      )
        .choices(RUN_MODES)
        .default(DEFAULT_RUN_MODE),
    )
    .option(
      '--online',
      'Allow internet lookups: sends package names and versions (nothing else) to osv.dev to find known-vulnerable dependencies',
    )
    .option('--no-browser', 'Skip headless Chromium browser and frontend chaos checks')
    .option('--no-cage', 'Disable the Serverless Production Cage preload agent and V8 heap limit')
    .option(
      '--cage-memory-mb <mb>',
      `Set V8 heap limit in MB for the Production Cage (${MIN_CAGE_MEMORY_MB}..${MAX_CAGE_MEMORY_MB}, default: ${DEFAULT_CAGE_MEMORY_MB})`,
      parseCageMemoryMbOption,
    )
    .option('--json', 'Output a deterministic machine-readable JSON audit report to stdout')
    .option('--plain', 'Print the full plain-text report instead of the live screen')
    .addOption(
      new Option(
        '--report <style>',
        'Final screen style: friendly (short, plain words) or technical (every finding with evidence)',
      )
        .choices(REPORT_STYLES)
        .default('friendly'),
    )
    .option(
      '--dossier <filePath>',
      'Write a structured Markdown Fix Dossier grouped by severity to <filePath>',
    )
    .option(
      '--badge <filePath>',
      'Write a shields.io badge JSON (score and colour) to <filePath>, to publish as a README badge',
    )
    .option('--auth-config <path>', 'Path to JSON file configuring userA and userB auth headers')
    .option(
      '--user-a-header <header>',
      'Repeatable HTTP header ("Name: Value") for primary userA authenticated probes',
      collectRepeatedOption,
      [],
    )
    .option(
      '--user-b-header <header>',
      'Repeatable HTTP header ("Name: Value") for secondary userB IDOR probes',
      collectRepeatedOption,
      [],
    )
    .option(
      '--owned-route <path>',
      'Repeatable private GET route path owned by userA for IDOR & cache checks',
      collectRepeatedOption,
      [],
    )
    .action(async (typedTarget: string | undefined, options: RunCommandOptions) => {
      // On stderr so --json output on stdout stays machine-readable.
      process.stderr.write(OWNERSHIP_NOTICE);
      if (options.mode === 'crazy') {
        process.stderr.write(
          'Crazy mode: heavy load and races. Use a throwaway copy, and close other programs first.\n',
        );
      }

      let target = typedTarget ?? '.';
      const canAsk =
        typedTarget === undefined &&
        options.json !== true &&
        options.plain !== true &&
        process.stdin.isTTY === true &&
        process.stdout.isTTY === true;
      if (canAsk) {
        const answer = await askProjectPath({ input: process.stdin, output: process.stdout });
        if (answer.kind === 'cancelled') {
          process.stdout.write('\n');
          process.exitCode = 130;
          return;
        }
        target = answer.path;
      }

      if (options.dossier !== undefined) {
        await validateDossierFilePath(options.dossier);
      }

      const auth: AuthConfig | undefined = await loadAndMergeAuthConfig({
        ...(options.authConfig !== undefined ? { authConfigPath: options.authConfig } : {}),
        userAHeaders: options.userAHeader,
        userBHeaders: options.userBHeader,
        ownedRoutes: options.ownedRoute,
      });

      const jsonMode = options.json === true;
      const executeRun = async (): Promise<void> => {
        // The live screen is for people at a terminal; --json and --plain keep the older text output.
        const screen =
          !jsonMode && options.plain !== true
            ? createScreenSession({
                output: process.stdout,
                errorOutput: process.stderr,
                env: process.env,
                version: CRASHBUDDY_VERSION,
                targetInput: target,
                style: options.report,
              })
            : undefined;

        const performAudit = (): Promise<AuditRunResult> =>
          runAudit({
            targetDir: target,
            ...(options.url !== undefined ? { url: options.url } : {}),
            server: options.server,
            browser: options.browser,
            noCage: !options.cage,
            ...(options.cageMemoryMb !== undefined ? { cageMemoryMb: options.cageMemoryMb } : {}),
            ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
            ...(options.port !== undefined ? { port: options.port } : {}),
            ...(options.ignoreRoutes.length > 0 ? { ignoreRoutes: options.ignoreRoutes } : {}),
            ...(options.only.length > 0 ? { onlyChecks: options.only } : {}),
            ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
            ...(options.online === true ? { allowOnlineLookups: true } : {}),
            mode: options.mode,
            ...(auth !== undefined ? { auth } : {}),
            onWarn: (message: string) => {
              const safeMsg = message
                .split('\n')
                .map((line) => redactAuthSecretsFromText(redactSecretsInText(line), auth))
                .join('\n');
              if (screen !== undefined) {
                screen.onWarn(safeMsg);
              } else {
                process.stderr.write(safeMsg);
              }
            },
            ...(screen !== undefined ? { onEvent: screen.onEvent } : {}),
            ...(!jsonMode && screen === undefined
              ? {
                  onLog: (message: string) => {
                    process.stdout.write(message);
                  },
                }
              : {}),
          });

        let audit: AuditRunResult;
        try {
          audit = await performAudit();
        } finally {
          // Always restore the cursor and print held warnings, even when the audit throws.
          screen?.stop();
        }

        const savedFiles: SavedFileInfo[] = [];
        if (options.dossier !== undefined) {
          const markdown = formatFixDossier(audit, {
            targetInput: target,
            ...(options.url !== undefined ? { url: options.url } : {}),
            ...(options.port !== undefined ? { port: options.port } : {}),
            ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
            ...(options.online === true ? { online: true } : {}),
            mode: options.mode,
            noServer: !options.server,
            noBrowser: !options.browser,
            noCage: !options.cage,
            ...(options.cageMemoryMb !== undefined ? { cageMemoryMb: options.cageMemoryMb } : {}),
            ...(options.ignoreRoutes.length > 0 ? { ignoreRoutes: options.ignoreRoutes } : {}),
            ...(options.authConfig !== undefined ? { authConfigPath: options.authConfig } : {}),
            ...(auth !== undefined ? { auth } : {}),
          });
          const savedPath = await writeFixDossier(options.dossier, markdown);
          if (screen !== undefined) {
            savedFiles.push({ label: 'Fix dossier', path: savedPath });
          } else if (!jsonMode) {
            process.stdout.write(`Fix Dossier written to: ${sanitizeForTerminal(savedPath)}\n\n`);
          }
        }

        if (options.badge !== undefined) {
          const report = buildJsonAuditReportPayload(audit, auth);
          const badgePath = await writeBadgeFile(
            options.badge,
            buildBadgePayload(report.survivalScore, report.verdict),
          );
          if (screen !== undefined) {
            savedFiles.push({ label: 'Score badge', path: badgePath });
          } else if (!jsonMode) {
            process.stdout.write(`Score badge written to: ${sanitizeForTerminal(badgePath)}\n\n`);
          }
        }

        if (jsonMode) {
          process.stdout.write(formatJsonAuditReport(audit, auth));
        } else if (screen !== undefined) {
          process.stdout.write(screen.renderFinalReport(audit, savedFiles));
        } else {
          process.stdout.write(
            `${formatAuditReport(audit.results, {
              ...(audit.cageTelemetry !== undefined ? { cageTelemetry: audit.cageTelemetry } : {}),
            })}\n\n`,
          );
        }

        if (!audit.launchGatePassed || audit.cleanupFailed) {
          process.exitCode = 1;
        }
      };

      if (jsonMode) {
        await withConsoleRedirectedToStderr(executeRun);
      } else {
        await executeRun();
      }
    });

  return program;
}

async function main(): Promise<void> {
  const program = createCli();
  await program.parseAsync(process.argv);
}

/**
 * Turns an error that stopped the run into the text printed on stderr.
 * People see only the message; the code stack is shown when CRASHBUDDY_DEBUG=1 is set,
 * because a stack trace looks like CrashBuddy itself crashed.
 */
export function formatFatalError(error: unknown, env: NodeJS.ProcessEnv): string {
  const showStack = env.CRASHBUDDY_DEBUG === '1';
  let detail: string;
  if (error instanceof Error) {
    detail = showStack ? (error.stack ?? error.message) : error.message;
  } else {
    detail = String(error);
  }
  const safeDetail = detail
    .split('\n')
    .map((line) => redactAuthSecretsFromText(redactSecretsInText(line)))
    .join('\n');
  const hint = showStack ? '' : '(Set CRASHBUDDY_DEBUG=1 to see the full error details.)\n';
  return `crashbuddy: fatal error: ${safeDetail}\n${hint}`;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((error: unknown) => {
    process.stderr.write(formatFatalError(error, process.env));
    process.exitCode = 1;
  });
}
