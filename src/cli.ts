import { resolve } from 'node:path';
import { Command, InvalidArgumentError } from 'commander';
import { sanityCheckPlugin } from './checks/sanity.js';
import { formatDiscoverySummary } from './core/format-discovery.js';
import { CheckRegistry } from './core/registry.js';
import { runDiscoverySafely } from './core/run-discovery.js';
import { sanitizeForTerminal } from './core/terminal-text.js';
import { startNextJsServer, type NextJsServerHandle } from './harness/nextjs-server.js';
import type { CheckContext, CheckResult } from './types/check.js';

interface RunCommandOptions {
  readonly url?: string;
  readonly server: boolean;
  readonly forceBuild?: boolean;
  readonly port?: number;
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

function formatResultLine(result: CheckResult): string {
  const status = result.passed ? 'PASS' : 'FAIL';
  return `[${status}] (${result.severity.toUpperCase()}) ${result.id} — ${result.summary} (${result.durationMs}ms)`;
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
    .option('-u, --url <url>', 'Optional running local or preview application URL')
    .option('--no-server', 'Skip starting the local Next.js production server')
    .option('--force-build', 'Force a fresh next build before starting the server')
    .option('-p, --port <number>', 'Explicit local port for the Next.js server', parsePortOption)
    .action(async (target: string, options: RunCommandOptions) => {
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

      let serverHandle: NextJsServerHandle | undefined;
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

        const effectiveUrl = options.url ?? serverHandle?.url;
        const ctx: CheckContext = {
          targetPath,
          ...(effectiveUrl !== undefined ? { localUrl: effectiveUrl } : {}),
          ...(serverHandle !== undefined ? { serverLogs: serverHandle.logs } : {}),
          discoveredRoutes,
          discovery,
        };

        const registry = new CheckRegistry();
        registry.register(sanityCheckPlugin);

        const results = await registry.runAll(ctx);

        for (const result of results) {
          process.stdout.write(`${formatResultLine(result)}\n`);
          if (!result.passed) {
            process.stdout.write(`  Evidence: ${result.evidence}\n`);
            if (result.affectedTarget !== undefined) {
              process.stdout.write(`  Target:   ${result.affectedTarget}\n`);
            }
            if (result.fixHint !== undefined) {
              process.stdout.write(`  Fix Hint: ${result.fixHint}\n`);
            }
          }
        }

        const failedCount = results.filter((r) => !r.passed).length;
        process.stdout.write(
          `\nCompleted ${results.length} check(s): ${results.length - failedCount} passed, ${failedCount} failed.\n`,
        );

        if (failedCount > 0) {
          process.exitCode = 1;
        }
      } finally {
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
