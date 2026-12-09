export type RouterType = 'app' | 'pages' | 'hybrid' | 'none';

export type RouteRouter = 'app' | 'pages';

/** HTTP methods supported by Next.js App Router route handlers. */
export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const;

export type HttpMethod = (typeof HTTP_METHODS)[number];

export interface DiscoveredRoute {
  /** Normalized public URL path (e.g., '/', '/login', '/items/[id]'). */
  readonly urlPath: string;
  /** POSIX-normalized file path relative to the project root. */
  readonly filePath: string;
  /** Next.js router that owns this route. */
  readonly router: RouteRouter;
  /** True when any URL segment contains dynamic parameters such as [id] or [...slug]. */
  readonly isDynamic: boolean;
}

export interface DiscoveredApiRoute {
  /** Normalized API endpoint path (e.g., '/api/users', '/api/items/[id]'). */
  readonly urlPath: string;
  /** POSIX-normalized file path relative to the project root. */
  readonly filePath: string;
  /** Next.js router that owns this endpoint. */
  readonly router: RouteRouter;
  /** Exported HTTP methods for App Router route files (empty for Pages Router API files). */
  readonly methods: readonly HttpMethod[];
}

export interface DiscoveredEnvFile {
  /** POSIX-normalized file path relative to the project root (e.g., '.env.local'). */
  readonly filePath: string;
  /** Environment variable key names only; secret values are never stored. */
  readonly keys: readonly string[];
}

export type DiscoveryOperation = 'stat' | 'readdir' | 'read' | 'realpath' | 'symlink-cycle';

/** A path that discovery could not fully inspect. Never contains file contents. */
export interface DiscoveryIssue {
  /** POSIX path relative to the project root (may start with '../' for symlink targets). */
  readonly path: string;
  /** Filesystem operation that failed. */
  readonly operation: DiscoveryOperation;
  /** Node.js error code such as EACCES, EPERM, ELOOP, or ENOENT. */
  readonly code: string;
}

/** A web stack or tool found in a project folder from its manifest and config files. */
export interface DetectedStack {
  /** Stable lowercase id such as 'django', 'laravel', 'express' or 'static-html'. */
  readonly id: string;
  /** Friendly display name such as 'Django'. */
  readonly name: string;
  /** Main language such as 'Python', 'JavaScript / TypeScript' or 'HTML'. */
  readonly language: string;
  /** Declared version when the manifest states one. Never a secret. */
  readonly version?: string;
  /** POSIX path, relative to the project root, of the file that revealed this stack. */
  readonly evidenceFile: string;
}

export interface DiscoveredProject {
  /** Resolved absolute path to the scanned repository root. */
  readonly rootDir: string;
  /** True when Next.js is detected via package.json or next.config.*. */
  readonly isNextJs: boolean;
  /** Declared Next.js version string from package.json, if present. */
  readonly nextVersion?: string;
  /** Detected Next.js router layout. */
  readonly routerType: RouterType;
  /** True when a top-level src/ directory exists. */
  readonly hasSrcDir: boolean;
  /** Discovered page routes across App and Pages routers. */
  readonly pageRoutes: readonly DiscoveredRoute[];
  /** Discovered API routes across App and Pages routers. */
  readonly apiRoutes: readonly DiscoveredApiRoute[];
  /** Relative POSIX paths of files containing a 'use server' directive. */
  readonly serverActionFiles: readonly string[];
  /** Relative POSIX path to proxy.{ts,js} or legacy middleware.{ts,js}, if present. */
  readonly proxyFile?: string;
  /** Relative POSIX path to next.config.{ts,mjs,js,cjs}, if present. */
  readonly nextConfigFile?: string;
  /** Discovered .env* files with variable key names only. */
  readonly envFiles: readonly DiscoveredEnvFile[];
  /** Web stacks and tools detected from manifest files, strongest match first. */
  readonly stacks: readonly DetectedStack[];
  /**
   * POSIX paths of project files (dependency, build and VCS folders skipped), sorted, capped at
   * `MAX_PROJECT_FILES`. Stack-independent checks read this list instead of walking again.
   */
  readonly projectFiles: readonly string[];
  /** True when the project had more files than `MAX_PROJECT_FILES`, so `projectFiles` is partial. */
  readonly projectFilesTruncated: boolean;
  /** Paths skipped because of permission errors, broken symlinks, or symlink cycles. */
  readonly issues: readonly DiscoveryIssue[];
}

/** Upper bound on `projectFiles` so a huge folder cannot exhaust memory. */
export const MAX_PROJECT_FILES = 5000;

/** Creates an empty fallback discovery object for non-Next.js or missing directories. */
export function createEmptyDiscovery(
  rootDir: string,
  issues: readonly DiscoveryIssue[] = [],
): DiscoveredProject {
  return {
    rootDir,
    isNextJs: false,
    routerType: 'none',
    hasSrcDir: false,
    pageRoutes: [],
    apiRoutes: [],
    serverActionFiles: [],
    envFiles: [],
    stacks: [],
    projectFiles: [],
    projectFilesTruncated: false,
    issues,
  };
}
