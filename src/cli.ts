import { resolve } from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { createBrowserSession, type BrowserSession } from './checks/browser/launcher.js';
import { parseHttpBaseUrl } from './checks/http-probe.js';
import { registerDefaultChecks } from './checks/index.js';
import { parseIgnoreRoutesOption } from './checks/route-filter.js';
import { loadAndMergeAuthConfig, redactHeaderSummary } from './core/auth-config.js';
import { formatDiscoverySummary } from './core/format-discovery.js';
import { formatAuditReport, shouldFailCiGate } from './core/format-report.js';
import { CheckRegistry } from './core/registry.js';
import { runDiscoverySafely } from './core/run-discovery.js';
import { sanitizeForTerminal } from './core/terminal-text.js';
import { startNextJsServer, type NextJsServerHandle } from './harness/nextjs-server.js';
import type { AuthConfig } from './types/auth.js';
import type { CheckContext } from './types/check.js';

interface RunCommandOptions {
  readonly url?: string;
  readonly server: boolean;
  readonly browser: boolean;
  readonly forceBuild?: boolean;
  readonly port?: number;
  readonly ignoreRoutes: readonly string[];
  readonly allowRemoteLoad?: boolean;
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
      '--allow-remote-load',
      'Allow load, concurrency, and large-payload checks against non-loopback URLs',
    )
    .option('--no-browser', 'Skip headless Chromium browser and frontend chaos checks')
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
      const auth: AuthConfig | undefined = await loadAndMergeAuthConfig({
        ...(options.authConfig !== undefined ? { authConfigPath: options.authConfig } : {}),
        userAHeaders: options.userAHeader,
        userBHeaders: options.userBHeader,
        ownedRoutes: options.ownedRoute,
      });

      const targetPath = resolve(target);
      const { discovery, failure } = await runDiscoverySafely(targetPath);
      if (failure !== undefined) {
        process.stderr.write(`${sanitizeForTerminal(failure)}\n`);
      }
      const discoveredRoutes = Array.from(
        new Set([
          ...discovery.pageRoutes.map((route) => route.urlPath),
          ...discovery.apiRoutes.map((route) => route.urlPath),
        ]),
      );

      process.stdout.write(`${formatDiscoverySummary(discovery)}\n\n`);

      if (auth !== undefined) {
        const authParts: string[] = [];
        if (auth.userA !== undefined) {
          const ownedCount = auth.userA.ownedRoutes?.length ?? 0;
          authParts.push(
            `userA headers=[${redactHeaderSummary(auth.userA.headers)}] ownedRoutes=${String(ownedCount)}`,
          );
        }
        if (auth.userB !== undefined) {
          authParts.push(`userB headers=[${redactHeaderSummary(auth.userB.headers)}]`);
        }
        process.stdout.write(`Auth Context:     ${authParts.join(' | ')}\n\n`);
      }

      let serverHandle: NextJsServerHandle | undefined;
      let browserSession: BrowserSession | undefined;
      try {
        if (discovery.isNextJs && options.server && options.url === undefined) {
          process.stdout.write('Starting local Next.js production server...\n');
          serverHandle = await startNextJsServer({
            rootDir: targetPath,
            ...(options.port !== undefined ? { port: options.port } : {}),
            ...(options.forceBuild !== undefined ? { forceBuild: options.forceBuild } : {}),
          });
          process.stdout.write(`Local Server: ${sanitizeForTerminal(serverHandle.url)}\n\n`);
        } else if (discovery.isNextJs && !options.server) {
          process.stdout.write('Local Server: skipped (--no-server)\n\n');
        }
        if (!options.browser) {
          process.stdout.write('Browser Checks: skipped (--no-browser)\n\n');
        }

        const effectiveUrl = options.url ?? serverHandle?.url;
        if (options.browser && effectiveUrl !== undefined) {
          browserSession = createBrowserSession();
        }

        const ctx: CheckContext = {
          targetPath,
          ...(effectiveUrl !== undefined ? { localUrl: effectiveUrl } : {}),
          ...(serverHandle !== undefined ? { serverLogs: serverHandle.logs } : {}),
          ...(options.ignoreRoutes.length > 0 ? { ignoredRoutes: options.ignoreRoutes } : {}),
          ...(options.allowRemoteLoad === true ? { allowRemoteLoad: true } : {}),
          ...(!options.browser ? { skipBrowser: true } : {}),
          ...(browserSession !== undefined ? { browserSession } : {}),
          ...(auth !== undefined ? { auth } : {}),
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registerDefaultChecks(registry);

        const results = await registry.runAll(ctx);
        process.stdout.write(`${formatAuditReport(results)}\n\n`);

        if (shouldFailCiGate(results)) {
          process.exitCode = 1;
        }
      } finally {
        if (browserSession !== undefined) {
          try {
            await browserSession.close();
          } catch (browserError: unknown) {
            const detail = browserError instanceof Error ? browserError.message : String(browserError);
            process.stderr.write(
              `Warning: failed to stop Chromium cleanly: ${sanitizeForTerminal(detail)}\n`,
            );
            process.exitCode = 1;
          }
        }
        if (serverHandle !== undefined) {
          try {
            await serverHandle.stop();
            process.stdout.write('Local Next.js server stopped.\n');
          } catch (stopError: unknown) {
            const detail = stopError instanceof Error ? stopError.message : String(stopError);
            process.stderr.write(
              `Warning: failed to stop local Next.js server cleanly: ${sanitizeForTerminal(detail)}\n`,
            );
            process.exitCode = 1;
          }
        }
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
