import { basename, join, resolve } from 'node:path';
import {
  createEmptyDiscovery,
  type DiscoveredApiRoute,
  type DiscoveredProject,
  type DiscoveredRoute,
  type DiscoveryIssue,
  type RouteRouter,
  type RouterType,
} from '../types/discovery.js';
import { scanEnvFiles } from './env-parser.js';
import {
  compareOrdinal,
  directoryExists,
  fileExists,
  readTextFile,
  toPosixRelative,
  walkFiles,
  type IssueSink,
} from './fs-utils.js';
import {
  classifyPagesFile,
  isAppPageFile,
  isAppRouteFile,
  isDeclarationFile,
  isDynamicUrl,
  normalizeAppRouterSegments,
} from './route-parser.js';
import { extractRouteMethods, hasUseServerDirective } from './source-analyzer.js';

const NEXT_CONFIG_CANDIDATES = [
  'next.config.ts',
  'next.config.mjs',
  'next.config.js',
  'next.config.cjs',
] as const;

const PROXY_FILE_CANDIDATES = [
  'proxy.ts',
  'proxy.js',
  'src/proxy.ts',
  'src/proxy.js',
  'middleware.ts',
  'middleware.js',
  'src/middleware.ts',
  'src/middleware.js',
] as const;

const SOURCE_FILE_EXT_RE = /\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/;

/** Dependency, VCS, and framework cache folders that never contain project source. */
const SKIPPED_DIRS_ANYWHERE: ReadonlySet<string> = new Set([
  'node_modules',
  '.next',
  '.git',
  '.turbo',
  '.vercel',
]);

/** Build output folders, only skipped at the project root so routes like /coverage still scan. */
const SKIPPED_DIRS_AT_ROOT: ReadonlySet<string> = new Set([
  'dist',
  'build',
  'out',
  'coverage',
  'public',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function extractNextVersion(pkg: Record<string, unknown>): string | undefined {
  const depSections = ['dependencies', 'devDependencies', 'peerDependencies'] as const;
  for (const section of depSections) {
    const deps = pkg[section];
    if (isRecord(deps) && typeof deps['next'] === 'string') {
      return deps['next'];
    }
  }
  return undefined;
}

async function readPackageJson(
  rootDir: string,
  issues: IssueSink,
): Promise<Record<string, unknown> | undefined> {
  const raw = await readTextFile(join(rootDir, 'package.json'), issues);
  if (raw === undefined) {
    return undefined;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw new Error(`Unexpected failure while parsing "${join(rootDir, 'package.json')}"`, {
      cause: error,
    });
  }
}

async function findFirstExistingFile(
  rootDir: string,
  candidates: readonly string[],
  issues: IssueSink,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await fileExists(join(rootDir, candidate), issues)) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveRouterDir(
  rootDir: string,
  candidates: readonly string[],
  issues: IssueSink,
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await directoryExists(join(rootDir, candidate), issues)) {
      return candidate;
    }
  }
  return undefined;
}

function determineRouterType(
  appDirRel: string | undefined,
  pagesDirRel: string | undefined,
): RouterType {
  if (appDirRel !== undefined && pagesDirRel !== undefined) {
    return 'hybrid';
  }
  if (appDirRel !== undefined) {
    return 'app';
  }
  if (pagesDirRel !== undefined) {
    return 'pages';
  }
  return 'none';
}

async function scanAppRouter(
  rootDir: string,
  appDirRel: string,
  pageRoutes: DiscoveredRoute[],
  apiRoutes: DiscoveredApiRoute[],
  issues: IssueSink,
): Promise<void> {
  const appRoot = join(rootDir, appDirRel);
  const files = await walkFiles(appRoot, issues, { skipUnderscoreDirs: true });

  for (const fullPath of files) {
    const fileName = basename(fullPath);
    const isPage = isAppPageFile(fileName);
    if (!isPage && !isAppRouteFile(fileName)) {
      continue;
    }

    const urlPath = normalizeAppRouterSegments(toPosixRelative(appRoot, fullPath));
    if (urlPath === undefined) {
      continue;
    }

    const filePath = toPosixRelative(rootDir, fullPath);
    if (isPage) {
      pageRoutes.push({ urlPath, filePath, router: 'app', isDynamic: isDynamicUrl(urlPath) });
      continue;
    }

    const source = await readTextFile(fullPath, issues, true);
    apiRoutes.push({
      urlPath,
      filePath,
      router: 'app',
      methods: source === undefined ? [] : extractRouteMethods(source),
    });
  }
}

async function scanPagesRouter(
  rootDir: string,
  pagesDirRel: string,
  pageRoutes: DiscoveredRoute[],
  apiRoutes: DiscoveredApiRoute[],
  issues: IssueSink,
): Promise<void> {
  const pagesRoot = join(rootDir, pagesDirRel);
  const files = await walkFiles(pagesRoot, issues);

  for (const fullPath of files) {
    const classified = classifyPagesFile(toPosixRelative(pagesRoot, fullPath));
    if (classified === undefined) {
      continue;
    }

    const filePath = toPosixRelative(rootDir, fullPath);
    if (classified.kind === 'api') {
      apiRoutes.push({ urlPath: classified.urlPath, filePath, router: 'pages', methods: [] });
    } else {
      pageRoutes.push({
        urlPath: classified.urlPath,
        filePath,
        router: 'pages',
        isDynamic: isDynamicUrl(classified.urlPath),
      });
    }
  }
}

async function scanServerActionFiles(rootDir: string, issues: IssueSink): Promise<string[]> {
  const allFiles = await walkFiles(rootDir, issues, {
    skipDirsAnywhere: SKIPPED_DIRS_ANYWHERE,
    skipDirsAtRoot: SKIPPED_DIRS_AT_ROOT,
  });
  const serverActionFiles: string[] = [];

  for (const fullPath of allFiles) {
    if (isDeclarationFile(fullPath) || !SOURCE_FILE_EXT_RE.test(fullPath)) {
      continue;
    }

    const source = await readTextFile(fullPath, issues, true);
    if (source !== undefined && hasUseServerDirective(source)) {
      serverActionFiles.push(toPosixRelative(rootDir, fullPath));
    }
  }

  serverActionFiles.sort(compareOrdinal);
  return serverActionFiles;
}

function countParallelSlotSegments(filePath: string): number {
  let count = 0;
  for (const segment of filePath.split('/')) {
    if (segment.startsWith('@')) {
      count += 1;
    }
  }
  return count;
}

function deduplicateAndSortRoutes<
  T extends { readonly urlPath: string; readonly filePath: string; readonly router: RouteRouter },
>(routes: T[]): T[] {
  const sorted = [...routes].sort((a, b) => {
    const byUrl = compareOrdinal(a.urlPath, b.urlPath);
    if (byUrl !== 0) {
      return byUrl;
    }
    if (a.router !== b.router) {
      return a.router === 'app' ? -1 : 1;
    }
    const bySlots =
      countParallelSlotSegments(a.filePath) - countParallelSlotSegments(b.filePath);
    if (bySlots !== 0) {
      return bySlots;
    }
    return compareOrdinal(a.filePath, b.filePath);
  });

  const deduplicated: T[] = [];
  const seenUrls = new Set<string>();
  for (const route of sorted) {
    if (!seenUrls.has(route.urlPath)) {
      seenUrls.add(route.urlPath);
      deduplicated.push(route);
    }
  }
  return deduplicated;
}

function finalizeIssues(rootDir: string, issues: IssueSink): DiscoveryIssue[] {
  const seen = new Set<string>();
  const finalized: DiscoveryIssue[] = [];
  for (const issue of issues) {
    const path = toPosixRelative(rootDir, issue.path) || '.';
    const key = `${issue.operation}\u0000${issue.code}\u0000${path}`;
    if (!seen.has(key)) {
      seen.add(key);
      finalized.push({ path, operation: issue.operation, code: issue.code });
    }
  }
  return finalized.sort((a, b) => compareOrdinal(a.path, b.path));
}

/**
 * Statically discovers routes, Server Actions, proxy/middleware, and .env* keys in a Next.js repo.
 * Filesystem problems (permissions, broken symlinks, symlink cycles) never reject; they are
 * reported in `issues`.
 */
export async function discoverNextJsProject(rootDir: string): Promise<DiscoveredProject> {
  const resolvedRoot = resolve(rootDir);
  const issues: IssueSink = [];

  if (!(await directoryExists(resolvedRoot, issues))) {
    return createEmptyDiscovery(resolvedRoot, finalizeIssues(resolvedRoot, issues));
  }

  const pkg = await readPackageJson(resolvedRoot, issues);
  const nextVersion = pkg === undefined ? undefined : extractNextVersion(pkg);
  const nextConfigFile = await findFirstExistingFile(resolvedRoot, NEXT_CONFIG_CANDIDATES, issues);
  if (nextVersion === undefined && nextConfigFile === undefined) {
    return createEmptyDiscovery(resolvedRoot, finalizeIssues(resolvedRoot, issues));
  }

  const hasSrcDir = await directoryExists(join(resolvedRoot, 'src'), issues);
  const proxyFile = await findFirstExistingFile(resolvedRoot, PROXY_FILE_CANDIDATES, issues);
  const appDirRel = await resolveRouterDir(resolvedRoot, ['app', 'src/app'], issues);
  const pagesDirRel = await resolveRouterDir(resolvedRoot, ['pages', 'src/pages'], issues);
  const routerType = determineRouterType(appDirRel, pagesDirRel);

  const pageRoutes: DiscoveredRoute[] = [];
  const apiRoutes: DiscoveredApiRoute[] = [];

  if (appDirRel !== undefined) {
    await scanAppRouter(resolvedRoot, appDirRel, pageRoutes, apiRoutes, issues);
  }
  if (pagesDirRel !== undefined) {
    await scanPagesRouter(resolvedRoot, pagesDirRel, pageRoutes, apiRoutes, issues);
  }

  const serverActionFiles = await scanServerActionFiles(resolvedRoot, issues);
  const envFiles = await scanEnvFiles(resolvedRoot, issues);

  return {
    rootDir: resolvedRoot,
    isNextJs: true,
    ...(nextVersion !== undefined ? { nextVersion } : {}),
    routerType,
    hasSrcDir,
    pageRoutes: deduplicateAndSortRoutes(pageRoutes),
    apiRoutes: deduplicateAndSortRoutes(apiRoutes),
    serverActionFiles,
    ...(proxyFile !== undefined ? { proxyFile } : {}),
    ...(nextConfigFile !== undefined ? { nextConfigFile } : {}),
    envFiles,
    stacks: [],
    projectFiles: [],
    projectFilesTruncated: false,
    issues: finalizeIssues(resolvedRoot, issues),
  };
}
