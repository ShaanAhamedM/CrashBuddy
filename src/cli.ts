import { resolve } from 'node:path';
import { Command } from 'commander';
import { sanityCheckPlugin } from './checks/sanity.js';
import { CheckRegistry } from './core/registry.js';
import type { CheckContext, CheckResult } from './types/check.js';
import { createEmptyDiscovery } from './types/discovery.js';

interface RunCommandOptions {
  readonly url?: string;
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
    .action(async (target: string, options: RunCommandOptions) => {
      const targetPath = resolve(target);
      const ctx: CheckContext = {
        targetPath,
        ...(options.url !== undefined ? { localUrl: options.url } : {}),
        discoveredRoutes: [],
        discovery: createEmptyDiscovery(targetPath),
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
    });

  return program;
}

async function main(): Promise<void> {
  const program = createCli();
  await program.parseAsync(process.argv);
}

void main();
