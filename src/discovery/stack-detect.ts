import type { DetectedStack } from '../types/discovery.js';

/** Reads a project file by its POSIX path relative to the project root. Undefined when unreadable. */
export type ReadProjectFile = (relativePath: string) => Promise<string | undefined>;

const MAX_MANIFESTS_READ = 24;
/** Manifests deeper than this (for example `a/b/c/package.json`) are ignored as likely samples or vendored code. */
const MAX_MANIFEST_DEPTH = 2;

const JS = 'JavaScript / TypeScript';

interface NodeRule {
  readonly dependency: string;
  readonly id: string;
  readonly name: string;
}

/** Order matters: the first matching rule is the primary stack of the package. */
const NODE_RULES: readonly NodeRule[] = [
  { dependency: 'next', id: 'nextjs', name: 'Next.js' },
  { dependency: 'nuxt', id: 'nuxt', name: 'Nuxt' },
  { dependency: '@remix-run/node', id: 'remix', name: 'Remix' },
  { dependency: '@sveltejs/kit', id: 'sveltekit', name: 'SvelteKit' },
  { dependency: 'astro', id: 'astro', name: 'Astro' },
  { dependency: '@nestjs/core', id: 'nestjs', name: 'NestJS' },
  { dependency: 'express', id: 'express', name: 'Express' },
  { dependency: 'fastify', id: 'fastify', name: 'Fastify' },
  { dependency: 'koa', id: 'koa', name: 'Koa' },
  { dependency: 'hono', id: 'hono', name: 'Hono' },
  { dependency: '@angular/core', id: 'angular', name: 'Angular' },
  { dependency: 'react-scripts', id: 'create-react-app', name: 'Create React App' },
  { dependency: 'vite', id: 'vite', name: 'Vite' },
];

type Rank = 0 | 1 | 2 | 3;
/** Lower ranks sort first: frameworks, then bare languages, then Docker, then plain HTML. */
const RANK_FRAMEWORK: Rank = 0;
const RANK_LANGUAGE: Rank = 1;
const RANK_DOCKER: Rank = 2;
const RANK_STATIC: Rank = 3;

interface Candidate extends DetectedStack {
  readonly rank: Rank;
  readonly depth: number;
}

function depthOf(relativePath: string): number {
  return relativePath.split('/').length - 1;
}

function baseName(relativePath: string): string {
  const slash = relativePath.lastIndexOf('/');
  return slash === -1 ? relativePath : relativePath.slice(slash + 1);
}

function candidate(
  stack: Omit<DetectedStack, 'evidenceFile'>,
  evidenceFile: string,
  rank: Rank,
): Candidate {
  return { ...stack, evidenceFile, rank, depth: depthOf(evidenceFile) };
}

function readStringMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      result[key] = entry;
    }
  }
  return result;
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return Object.fromEntries(Object.entries(parsed));
    }
  } catch {
    // A broken manifest is simply not evidence of a stack.
  }
  return undefined;
}

function detectNode(text: string, file: string): Candidate[] {
  const pkg = parseJsonObject(text);
  if (pkg === undefined) {
    return [];
  }
  const deps = { ...readStringMap(pkg['devDependencies']), ...readStringMap(pkg['dependencies']) };
  const found: Candidate[] = [];
  for (const rule of NODE_RULES) {
    const version = deps[rule.dependency];
    if (version !== undefined) {
      found.push(
        candidate({ id: rule.id, name: rule.name, language: JS, version }, file, RANK_FRAMEWORK),
      );
    }
  }
  // Vite is a build tool that often sits beside a real framework; keep it only when nothing else matched.
  const primary = found.filter((stack) => stack.id !== 'vite');
  if (primary.length > 0) {
    return primary;
  }
  if (found.length > 0) {
    return found;
  }
  return [candidate({ id: 'node', name: 'Node.js', language: JS }, file, RANK_LANGUAGE)];
}

function pythonVersion(text: string, packageName: string): string | undefined {
  const match = new RegExp(`^\\s*${packageName}\\s*(?:==|~=|>=|<=|>|<)\\s*([\\w.]+)`, 'im').exec(
    text,
  );
  return match?.[1];
}

function detectPython(text: string, file: string): Candidate[] {
  const lower = text.toLowerCase();
  const rules: readonly { readonly pattern: RegExp; readonly id: string; readonly name: string }[] =
    [
      { pattern: /(?:^|[^\w-])django(?![\w-])/, id: 'django', name: 'Django' },
      { pattern: /(?:^|[^\w-])fastapi(?![\w-])/, id: 'fastapi', name: 'FastAPI' },
      { pattern: /(?:^|[^\w-])flask(?![\w-])/, id: 'flask', name: 'Flask' },
    ];
  const found: Candidate[] = [];
  for (const rule of rules) {
    if (rule.pattern.test(lower)) {
      const version = pythonVersion(text, rule.id);
      found.push(
        candidate(
          { id: rule.id, name: rule.name, language: 'Python', ...(version ? { version } : {}) },
          file,
          RANK_FRAMEWORK,
        ),
      );
    }
  }
  if (found.length > 0) {
    return found;
  }
  return [candidate({ id: 'python', name: 'Python', language: 'Python' }, file, RANK_LANGUAGE)];
}

function detectPhp(text: string, file: string): Candidate[] {
  const composer = parseJsonObject(text);
  const require = composer === undefined ? {} : readStringMap(composer['require']);
  const laravel = require['laravel/framework'];
  if (laravel !== undefined) {
    return [
      candidate(
        { id: 'laravel', name: 'Laravel', language: 'PHP', version: laravel },
        file,
        RANK_FRAMEWORK,
      ),
    ];
  }
  const symfony = require['symfony/framework-bundle'] ?? require['symfony/symfony'];
  if (symfony !== undefined) {
    return [
      candidate(
        { id: 'symfony', name: 'Symfony', language: 'PHP', version: symfony },
        file,
        RANK_FRAMEWORK,
      ),
    ];
  }
  return [candidate({ id: 'php', name: 'PHP', language: 'PHP' }, file, RANK_LANGUAGE)];
}

function detectRuby(text: string, file: string): Candidate[] {
  const gem = (name: string): boolean => new RegExp(`^\\s*gem\\s+['"]${name}['"]`, 'm').test(text);
  if (gem('rails')) {
    return [
      candidate({ id: 'rails', name: 'Ruby on Rails', language: 'Ruby' }, file, RANK_FRAMEWORK),
    ];
  }
  if (gem('sinatra')) {
    return [candidate({ id: 'sinatra', name: 'Sinatra', language: 'Ruby' }, file, RANK_FRAMEWORK)];
  }
  return [candidate({ id: 'ruby', name: 'Ruby', language: 'Ruby' }, file, RANK_LANGUAGE)];
}

function detectGo(text: string, file: string): Candidate[] {
  const rules: readonly { readonly module: string; readonly id: string; readonly name: string }[] =
    [
      { module: 'github.com/gin-gonic/gin', id: 'gin', name: 'Gin' },
      { module: 'github.com/labstack/echo', id: 'echo', name: 'Echo' },
      { module: 'github.com/gofiber/fiber', id: 'fiber', name: 'Fiber' },
    ];
  for (const rule of rules) {
    if (text.includes(rule.module)) {
      return [candidate({ id: rule.id, name: rule.name, language: 'Go' }, file, RANK_FRAMEWORK)];
    }
  }
  return [candidate({ id: 'go', name: 'Go', language: 'Go' }, file, RANK_LANGUAGE)];
}

function detectJava(text: string, file: string): Candidate[] {
  if (text.includes('spring-boot')) {
    return [
      candidate({ id: 'spring-boot', name: 'Spring Boot', language: 'Java' }, file, RANK_FRAMEWORK),
    ];
  }
  return [candidate({ id: 'java', name: 'Java', language: 'Java' }, file, RANK_LANGUAGE)];
}

function detectDotnet(text: string, file: string): Candidate[] {
  if (text.includes('Microsoft.NET.Sdk.Web')) {
    return [
      candidate({ id: 'aspnet', name: 'ASP.NET Core', language: 'C#' }, file, RANK_FRAMEWORK),
    ];
  }
  return [candidate({ id: 'dotnet', name: '.NET', language: 'C#' }, file, RANK_LANGUAGE)];
}

type ManifestDetector = (text: string, file: string) => Candidate[];

function manifestDetectorFor(fileName: string): ManifestDetector | undefined {
  const name = fileName.toLowerCase();
  if (name === 'package.json') return detectNode;
  if (name === 'composer.json') return detectPhp;
  if (name === 'gemfile') return detectRuby;
  if (name === 'go.mod') return detectGo;
  if (name === 'pom.xml' || name === 'build.gradle' || name === 'build.gradle.kts')
    return detectJava;
  if (name.endsWith('.csproj')) return detectDotnet;
  if (
    name === 'pyproject.toml' ||
    name === 'pipfile' ||
    name === 'setup.py' ||
    (name.startsWith('requirements') && name.endsWith('.txt'))
  ) {
    return detectPython;
  }
  return undefined;
}

function isDockerFile(fileName: string): boolean {
  const name = fileName.toLowerCase();
  return (
    name === 'dockerfile' ||
    name.startsWith('dockerfile.') ||
    /^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/.test(name)
  );
}

/**
 * Works out which web stacks a project uses from its manifest files. Pure apart from `read`, so it
 * is easy to test. Never throws: unreadable or broken manifests just add no evidence.
 */
export async function detectStacks(
  projectFiles: readonly string[],
  read: ReadProjectFile,
): Promise<DetectedStack[]> {
  const candidates: Candidate[] = [];
  let manifestsRead = 0;

  for (const file of projectFiles) {
    if (depthOf(file) > MAX_MANIFEST_DEPTH) {
      continue;
    }
    const name = baseName(file);

    if (isDockerFile(name)) {
      candidates.push(
        candidate({ id: 'docker', name: 'Docker', language: 'Dockerfile' }, file, RANK_DOCKER),
      );
      continue;
    }
    if (name === 'wp-config.php' || name === 'wp-config-sample.php') {
      candidates.push(
        candidate({ id: 'wordpress', name: 'WordPress', language: 'PHP' }, file, RANK_FRAMEWORK),
      );
      continue;
    }

    const detector = manifestDetectorFor(name);
    if (detector === undefined || manifestsRead >= MAX_MANIFESTS_READ) {
      continue;
    }
    manifestsRead += 1;
    const text = await read(file);
    if (text === undefined) {
      continue;
    }
    candidates.push(...detector(text, file));
  }

  const hasRealStack = candidates.some((entry) => entry.rank !== RANK_DOCKER);
  if (!hasRealStack) {
    // The top-level index.html is the site. Only when there is none, try one folder down (a site
    // kept in public/ or site/). Without this, about/index.html sorts first and CrashBuddy served
    // just the about/ folder, so the real home page and its scripts were missing.
    const isIndex = (file: string): boolean => baseName(file).toLowerCase() === 'index.html';
    const html =
      projectFiles.find((file) => depthOf(file) === 0 && isIndex(file)) ??
      projectFiles.find((file) => depthOf(file) === 1 && isIndex(file));
    if (html !== undefined) {
      candidates.push(
        candidate(
          { id: 'static-html', name: 'Plain HTML site', language: 'HTML' },
          html,
          RANK_STATIC,
        ),
      );
    }
  }

  // Keep one entry per stack id: the shallowest manifest wins.
  const best = new Map<string, Candidate>();
  for (const entry of candidates) {
    const existing = best.get(entry.id);
    if (existing === undefined || entry.depth < existing.depth) {
      best.set(entry.id, entry);
    }
  }
  // A bare-language entry (python, php, node...) is redundant once a framework of that language exists.
  const all = [...best.values()];
  const frameworkLanguages = new Set(
    all.filter((entry) => entry.rank === RANK_FRAMEWORK).map((entry) => entry.language),
  );
  return all
    .filter((entry) => !(entry.rank === RANK_LANGUAGE && frameworkLanguages.has(entry.language)))
    .sort(
      (a, b) => a.rank - b.rank || a.depth - b.depth || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .map(({ id, name, language, version, evidenceFile }) => ({
      id,
      name,
      language,
      ...(version !== undefined ? { version } : {}),
      evidenceFile,
    }));
}
