import { basename, join, resolve } from 'node:path';
import {
  createEmptyDiscovery,
  type DiscoveredApiRoute,
  type DiscoveredProject,
  type DiscoveredRoute,
  type RouterType,
} from '../types/discovery.js';
import { scanEnvFiles } from './env-parser.js';
import {
  directoryExists,
  fileExists,
  readTextFileSafe,
  toPosixRelative,
  walkFiles,
} from './fs-utils.js';
import {
  classifyPagesFile,
  extractRouteMethods,
  hasUseServerDirective,
  isAppPageFile,
  isAppRouteFile,
  isDynamicUrl,
  normalizeAppRouterSegments,
} from './route-parser.js';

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

const SOURCE_FILE_EXT_RE = /\.(ts|tsx|js|jsx)$/;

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

async function readPackageJsonSafe(
  rootDir: string,
): Promise<Record<string, unknown> | undefined> {
  const raw = await readTextFileSafe(join(rootDir, 'package.json'));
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
    throw error;
  }
}

async function findFirstExistingFile(
  rootDir: string,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await fileExists(join(rootDir, candidate))) {
      return candidate;
    }
  }
  return undefined;
}

async function resolveRouterDir(
  rootDir: string,
  candidates: readonly string[],
): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await directoryExists(join(rootDir, candidate))) {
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
): Promise<void> {
  const appRoot = join(rootDir, appDirRel);
  const files = await walkFiles(appRoot, { skipUnderscoreDirs: true });

  for (const fullPath of files) {
    const relInApp = toPosixRelative(appRoot, fullPath);
    const fileName = basename(fullPath);

    if (isAppPageFile(fileName)) {
      const urlPath = normalizeAppRouterSegments(relInApp);
      if (urlPath !== undefined) {
        pageRoutes.push({
          urlPath,
          filePath: toPosixRelative(rootDir, fullPath),
          router: 'app',
          isDynamic: isDynamicUrl(urlPath),
        });
      }
    } else if (isAppRouteFile(fileName)) {
      const urlPath = normalizeAppRouterSegments(relInApp);
      if (urlPath !== undefined) {
        const source = (await readTextFileSafe(fullPath)) ?? '';
        apiRoutes.push({
          urlPath,
          filePath: toPosixRelative(rootDir, fullPath),
          router: 'app',
          methods: extractRouteMethods(source),
        });
      }
    }
  }
}

async function scanPagesRouter(
  rootDir: string,
  pagesDirRel: string,
  pageRoutes: DiscoveredRoute[],
  apiRoutes: DiscoveredApiRoute[],
): Promise<void> {
  const pagesRoot = join(rootDir, pagesDirRel);
  const files = await walkFiles(pagesRoot);

  for (const fullPath of files) {
    const relInPages = toPosixRelative(pagesRoot, fullPath);
    const classified = classifyPagesFile(relInPages);
    if (classified === undefined) {
      continue;
    }

    const filePath = toPosixRelative(rootDir, fullPath);
    if (classified.kind === 'api') {
      apiRoutes.push({
        urlPath: classified.urlPath,
        filePath,
        router: 'pages',
        methods: [],
      });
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

async function scanServerActionFiles(rootDir: string): Promise<string[]> {
  const allFiles = await walkFiles(rootDir);
  const serverActionFiles: string[] = [];

  for (const fullPath of allFiles) {
    if (fullPath.endsWith('.d.ts') || !SOURCE_FILE_EXT_RE.test(fullPath)) {
      continue;
    }

    const source = await readTextFileSafe(fullPath);
    if (source !== undefined && hasUseServerDirective(source)) {
      serverActionFiles.push(toPosixRelative(rootDir, fullPath));
    }
  }

  serverActionFiles.sort((a, b) => a.localeCompare(b));
  return serverActionFiles;
}

function sortRoutesByUrl<T extends { readonly urlPath: string; readonly filePath: string }>(
  routes: T[],
): T[] {
  return routes.sort(
    (a, b) => a.urlPath.localeCompare(b.urlPath) || a.filePath.localeCompare(b.filePath),
  );
}

/** Statically discovers routes, Server Actions, proxy/middleware, and .env* keys in a Next.js repo. */
export async function discoverNextJsProject(rootDir: string): Promise<DiscoveredProject> {
  const resolvedRoot = resolve(rootDir);
  if (!(await directoryExists(resolvedRoot))) {
    return createEmptyDiscovery(resolvedRoot);
  }

  const pkg = await readPackageJsonSafe(resolvedRoot);
  if (pkg === undefined) {
    return createEmptyDiscovery(resolvedRoot);
  }

  const nextVersion = extractNextVersion(pkg);
  const nextConfigFile = await findFirstExistingFile(resolvedRoot, NEXT_CONFIG_CANDIDATES);
  if (nextVersion === undefined && nextConfigFile === undefined) {
    return createEmptyDiscovery(resolvedRoot);
  }

  const hasSrcDir = await directoryExists(join(resolvedRoot, 'src'));
  const proxyFile = await findFirstExistingFile(resolvedRoot, PROXY_FILE_CANDIDATES);
  const appDirRel = await resolveRouterDir(resolvedRoot, ['app', 'src/app']);
  const pagesDirRel = await resolveRouterDir(resolvedRoot, ['pages', 'src/pages']);
  const routerType = determineRouterType(appDirRel, pagesDirRel);

  const pageRoutes: DiscoveredRoute[] = [];
  const apiRoutes: DiscoveredApiRoute[] = [];

  if (appDirRel !== undefined) {
    await scanAppRouter(resolvedRoot, appDirRel, pageRoutes, apiRoutes);
  }
  if (pagesDirRel !== undefined) {
    await scanPagesRouter(resolvedRoot, pagesDirRel, pageRoutes, apiRoutes);
  }

  const [serverActionFiles, envFiles] = await Promise.all([
    scanServerActionFiles(resolvedRoot),
    scanEnvFiles(resolvedRoot),
  ]);

  return {
    rootDir: resolvedRoot,
    isNextJs: true,
    ...(nextVersion !== undefined ? { nextVersion } : {}),
    routerType,
    hasSrcDir,
    pageRoutes: sortRoutesByUrl(pageRoutes),
    apiRoutes: sortRoutesByUrl(apiRoutes),
    serverActionFiles,
    ...(proxyFile !== undefined ? { proxyFile } : {}),
    ...(nextConfigFile !== undefined ? { nextConfigFile } : {}),
    envFiles,
  };
}
