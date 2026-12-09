import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import { createGitignoreMatcher } from './gitignore.js';
import {
  forEachBoundedFile,
  formatCappedEvidence,
  getBaseName,
  isRealEnvFileName,
  makePassResult,
  makeSkippedResult,
} from './project-files.js';

const CHECK_ID = 'config/missing-gitignore';

const NODE_STACK_IDS = new Set([
  'node',
  'nextjs',
  'nuxt',
  'remix',
  'sveltekit',
  'astro',
  'nestjs',
  'express',
  'fastify',
  'koa',
  'hono',
  'angular',
  'create-react-app',
  'vite',
]);

const PYTHON_STACK_IDS = new Set(['python', 'django', 'flask', 'fastapi']);
const PHP_STACK_IDS = new Set(['php', 'laravel', 'symfony']);

interface DependencyIgnoreRule {
  readonly label: string;
  readonly stackIds: ReadonlySet<string>;
  readonly isIgnored: (isIgnoredPath: (relPath: string) => boolean) => boolean;
}

const DEPENDENCY_IGNORE_RULES: readonly DependencyIgnoreRule[] = [
  {
    label: 'node_modules/',
    stackIds: NODE_STACK_IDS,
    isIgnored: (isIgnoredPath) => isIgnoredPath('node_modules/x'),
  },
  {
    label: 'venv/ or .venv/',
    stackIds: PYTHON_STACK_IDS,
    isIgnored: (isIgnoredPath) => isIgnoredPath('venv/x') || isIgnoredPath('.venv/x'),
  },
  {
    label: 'vendor/',
    stackIds: PHP_STACK_IDS,
    isIgnored: (isIgnoredPath) => isIgnoredPath('vendor/x'),
  },
];

function hasRealEnvFilesInProject(ctx: CheckContext): boolean {
  return (
    ctx.discovery.projectFiles.some((relPath) => isRealEnvFileName(getBaseName(relPath))) ||
    ctx.discovery.envFiles.some((envFile) => isRealEnvFileName(getBaseName(envFile.filePath)))
  );
}

/** Checks that a root `.gitignore` exists and covers `.env` files and stack dependency folders. */
export const missingGitignoreCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Missing .gitignore',
  category: 'config',
  description:
    'Checks that a root .gitignore exists and excludes .env files and dependency directories for detected stacks.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();

    if (ctx.discovery.stacks.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'No supported project stacks detected.');
    }

    const hasRootGitignore = ctx.discovery.projectFiles.includes('.gitignore');
    if (!hasRootGitignore) {
      const stackNames = ctx.discovery.stacks.map((stack) => stack.id).join(', ');
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'medium',
        summary: 'No root .gitignore file found.',
        evidence: formatCappedEvidence(
          [`.gitignore: missing at project root (detected stacks: ${stackNames})`],
          ctx.discovery.projectFilesTruncated,
        ),
        affectedTarget: '.gitignore',
        fixHint:
          'Add a root .gitignore file that excludes .env* files and dependency directories (such as node_modules/, venv/, or vendor/).',
        durationMs: elapsedMs(startedAt),
      };
    }

    let rootContent: string | undefined;
    const scan = await forEachBoundedFile(ctx, ['.gitignore'], ({ content }) => {
      rootContent = content;
    });

    if (rootContent === undefined) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'medium',
        summary: 'Root .gitignore exists but could not be read.',
        evidence: formatCappedEvidence(
          ['.gitignore: unreadable or exceeds the 1 MB file limit'],
          scan.partial,
        ),
        affectedTarget: '.gitignore',
        fixHint:
          'Ensure the root .gitignore is a readable UTF-8 text file under 1 MB covering .env* files and stack dependency folders.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const matcher = createGitignoreMatcher([{ dir: '', content: rootContent }]);
    const gaps: string[] = [];

    const ignoresEnv = matcher.isIgnored('.env');
    const ignoresEnvLocal = matcher.isIgnored('.env.local');
    const missingEnvRule = !ignoresEnv || !ignoresEnvLocal;
    if (!ignoresEnv && !ignoresEnvLocal) {
      gaps.push('.gitignore: does not ignore .env or .env.local');
    } else if (!ignoresEnv) {
      gaps.push('.gitignore: does not ignore .env');
    } else if (!ignoresEnvLocal) {
      gaps.push('.gitignore: does not ignore .env.local');
    }

    for (const rule of DEPENDENCY_IGNORE_RULES) {
      throwIfAborted(ctx.signal);
      const applies = ctx.discovery.stacks.some((stack) => rule.stackIds.has(stack.id));
      if (applies && !rule.isIgnored((relPath) => matcher.isIgnored(relPath))) {
        gaps.push(`.gitignore: does not ignore ${rule.label}`);
      }
    }

    if (gaps.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'Root .gitignore ignores .env files and stack dependency folders.',
        formatCappedEvidence(
          ['.gitignore: covers .env, .env.local, and detected stack dependency folders.'],
          scan.partial,
        ),
      );
    }

    const severity = missingEnvRule && hasRealEnvFilesInProject(ctx) ? 'medium' : 'low';
    const stackList = ctx.discovery.stacks.map((stack) => sanitizeForTerminal(stack.id)).join(', ');

    return {
      id: CHECK_ID,
      passed: false,
      severity,
      summary: 'Root .gitignore is missing recommended ignore rules.',
      evidence: formatCappedEvidence(gaps, scan.partial, [`Detected stacks: ${stackList}`]),
      affectedTarget: '.gitignore',
      fixHint:
        'Update your root .gitignore to ignore .env, .env.*, and dependency folders for your stack (such as node_modules/, venv/, or vendor/).',
      durationMs: elapsedMs(startedAt),
    };
  },
};
