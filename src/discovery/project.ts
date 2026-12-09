import { join, resolve } from 'node:path';
import {
  createEmptyDiscovery,
  MAX_PROJECT_FILES,
  type DiscoveredProject,
} from '../types/discovery.js';
import {
  compareOrdinal,
  directoryExists,
  readTextFile,
  toPosixRelative,
  walkFiles,
  type IssueSink,
} from './fs-utils.js';
import { discoverNextJsProject } from './nextjs.js';
import { detectStacks } from './stack-detect.js';

/** Folders that hold dependencies, build output, caches or version-control data, never user code. */
const SKIPPED_DIRECTORIES: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  'venv',
  '.venv',
  '__pycache__',
  '.tox',
  'vendor',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.turbo',
  '.cache',
  'coverage',
  'target',
  '.gradle',
  'obj',
  '.idea',
  '.vscode',
]);

/**
 * Discovers any project folder: the Next.js details when it is a Next.js app, plus the detected
 * stacks and a shared list of project files for the stack-independent checks. Never rejects for
 * filesystem problems.
 */
export async function discoverProject(rootDir: string): Promise<DiscoveredProject> {
  const resolvedRoot = resolve(rootDir);
  const base = await discoverNextJsProject(resolvedRoot);

  const issues: IssueSink = [];
  if (!(await directoryExists(resolvedRoot, issues))) {
    return base.rootDir === resolvedRoot ? base : createEmptyDiscovery(resolvedRoot, base.issues);
  }

  const walked = await walkFiles(resolvedRoot, issues, { skipDirsAnywhere: SKIPPED_DIRECTORIES });
  const relativeFiles = walked
    .map((fullPath) => toPosixRelative(resolvedRoot, fullPath))
    .sort(compareOrdinal);
  const truncated = relativeFiles.length > MAX_PROJECT_FILES;
  const projectFiles = truncated ? relativeFiles.slice(0, MAX_PROJECT_FILES) : relativeFiles;

  const stacks = await detectStacks(projectFiles, (relativePath) =>
    readTextFile(join(resolvedRoot, relativePath), issues),
  );

  return { ...base, stacks, projectFiles, projectFilesTruncated: truncated };
}
