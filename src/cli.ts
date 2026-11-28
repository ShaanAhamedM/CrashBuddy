import { Command, InvalidArgumentError } from 'commander';
import { formatCheckCatalog, getRegisteredCheckCatalog } from './checks/catalog.js';
import { parseHttpBaseUrl } from './checks/http-probe.js';
import { parseIgnoreRoutesOption } from './checks/route-filter.js';
import { parseOnlyCheckIds, runAudit } from './core/audit-runner.js';
import { loadAndMergeAuthConfig } from './core/auth-config.js';
import {
  formatFixDossier,
  formatJsonAuditReport,
  writeFixDossier,
} from './core/format-dossier.js';
import { formatAuditReport } from './core/format-report.js';
import { sanitizeForTerminal } from './core/terminal-text.js';
import { runStdioMcpServer } from './mcp/server.js';
import type { AuthConfig } from './types/auth.js';

interface RunCommandOptions {
  readonly url?: string;
  readonly server: boolean;
  readonly browser: boolean;
  readonly forceBuild?: boolean;
  readonly port?: number;
  readonly ignoreRoutes: readonly string[];
  readonly only: readonly string[];
  readonly allowRemoteLoad?: boolean;
  readonly json?: boolean;
  readonly dossier?: string;
  readonly authConfig?: string;
  readonly userAHeader: readonly string[];
  readonly userBHeader: readonly string[];
  readonly ownedRoute: readonly string[];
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
    throw new InvalidArgumentError(detail);
  }
  return trimmed;
}

function collectIgnoreRoutes(value: string, previous: readonly string[]): readonly string[] {
  return parseIgnoreRoutesOption([...previous, value]);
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

export function createCli(): Command {
  const program = new Command();

  program
    .name('crashtest')
    .description(
      'Production-readiness auditing, load-testing, and browser chaos CLI for Vercel/Next.js apps',
    )
    .version('0.1.0');

  program
    .command('list')
    .description('List all registered CrashTest check IDs, categories, and descriptions')
    .action(() => {
      process.stdout.write(`${formatCheckCatalog(getRegisteredCheckCatalog())}\n`);
    });

  program
    .command('mcp')
    .description('Start the local CrashTest Model Context Protocol (MCP) server over stdio')
    .action(async () => {
      await runStdioMcpServer();
    });

  program
    .command('run')
    .description('Execute registered CrashTest checks against a target project')
    .argument('[target]', 'Path to target repository', '.')
    .option(
      '-u, --url <url>',
      'Optional running local or preview application URL (http:// or https://)',
      parseUrlOption,
    )
    .option('--no-server', 'Skip starting the local Next.js production server')
    .option('--force-build', 'Force a fresh next build before starting the server')
    .option('-p, --port <number>', 'Explicit local port for the Next.js server', parsePortOption)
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
    .option('--no-browser', 'Skip headless Chromium browser and frontend chaos checks')
    .option('--json', 'Output a deterministic machine-readable JSON audit report to stdout')
    .option(
      '--dossier <filePath>',
      'Write a structured Markdown Fix Dossier grouped by severity to <filePath>',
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
    .action(async (target: string, options: RunCommandOptions) => {
      if (options.dossier !== undefined && options.dossier.trim() === '') {
        throw new Error('--dossier file path cannot be empty.');
      }

      const auth: AuthConfig | undefined = await loadAndMergeAuthConfig({
        ...(options.authConfig !== undefined ? { authConfigPath: options.authConfig } : {}),
        userAHeaders: options.userAHeader,
        userBHeaders: options.userBHeader,
        ownedRoutes: options.ownedRoute,
      });

      const jsonMode = options.json === true;
      const audit = await runAudit({
        targetDir: target,
        ...(options.url !== undefined ? { url: options.url } : {}),
        server: options.server,
        browser: options.browser,
        ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(options.ignoreRoutes.length > 0 ? { ignoreRoutes: options.ignoreRoutes } : {}),
        ...(options.only.length > 0 ? { onlyChecks: options.only } : {}),
        ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
        ...(auth !== undefined ? { auth } : {}),
        ...(!jsonMode
          ? {
              onLog: (message: string) => {
                process.stdout.write(message);
              },
            }
          : {}),
      });

      if (options.dossier !== undefined) {
        const markdown = formatFixDossier(audit, {
          targetInput: target,
          noServer: !options.server,
          noBrowser: !options.browser,
          ...(options.ignoreRoutes.length > 0 ? { ignoreRoutes: options.ignoreRoutes } : {}),
          ...(options.authConfig !== undefined ? { authConfigPath: options.authConfig } : {}),
          ...(auth !== undefined ? { auth } : {}),
        });
        const savedPath = await writeFixDossier(options.dossier, markdown);
        if (!jsonMode) {
          process.stdout.write(`Fix Dossier written to: ${sanitizeForTerminal(savedPath)}\n\n`);
        }
      }

      if (jsonMode) {
        process.stdout.write(formatJsonAuditReport(audit, auth));
      } else {
        process.stdout.write(`${formatAuditReport(audit.results)}\n\n`);
      }

      if (!audit.launchGatePassed || audit.cleanupFailed) {
        process.exitCode = 1;
      }
    });

  return program;
}

async function main(): Promise<void> {
  const program = createCli();
  await program.parseAsync(process.argv);
}

main().catch((error: unknown) => {
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.stderr.write(`crashtest: fatal error: ${sanitizeForTerminal(detail)}\n`);
  process.exitCode = 1;
});
