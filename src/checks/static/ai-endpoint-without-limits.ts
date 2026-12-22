import { throwIfAborted } from '../../core/abort.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';
import { IGNORE_MARKER, isCommentLine, isLiveCode, isSkippedRulePath } from '../../rules/scan.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from '../project/findings.js';
import {
  forEachBoundedFile,
  getBaseName,
  getDirName,
  makePassResult,
  makeSkippedResult,
  splitLines,
} from '../project/project-files.js';

const CHECK_ID = 'auth/ai-endpoint-without-limits';

/** Packages whose calls are billed per use, by the name shown in the report. */
const JS_AI_PACKAGES: ReadonlyMap<string, string> = new Map([
  ['openai', 'OpenAI'],
  ['@anthropic-ai/sdk', 'Anthropic'],
  ['@google/generative-ai', 'Google Gemini'],
  ['@google/genai', 'Google Gemini'],
  ['groq-sdk', 'Groq'],
  ['@mistralai/mistralai', 'Mistral'],
  ['cohere-ai', 'Cohere'],
  ['replicate', 'Replicate'],
  ['together-ai', 'Together AI'],
]);

/** Package families matched by prefix, such as `@ai-sdk/openai` or `@langchain/anthropic`. */
const JS_AI_PACKAGE_PREFIXES: readonly (readonly [string, string])[] = [
  ['@ai-sdk/', 'the AI SDK'],
  ['@langchain/', 'LangChain'],
  ['langchain', 'LangChain'],
];

const PY_AI_MODULES: ReadonlyMap<string, string> = new Map([
  ['openai', 'OpenAI'],
  ['anthropic', 'Anthropic'],
  ['google.generativeai', 'Google Gemini'],
  ['google.genai', 'Google Gemini'],
  ['groq', 'Groq'],
  ['mistralai', 'Mistral'],
  ['cohere', 'Cohere'],
  ['replicate', 'Replicate'],
  ['litellm', 'LiteLLM'],
  ['langchain', 'LangChain'],
  ['langchain_openai', 'LangChain'],
  ['langchain_anthropic', 'LangChain'],
]);

/** AI APIs called directly with fetch, axios or requests. */
const AI_API_HOSTS: readonly (readonly [string, string])[] = [
  ['api.openai.com', 'OpenAI'],
  ['api.anthropic.com', 'Anthropic'],
  ['generativelanguage.googleapis.com', 'Google Gemini'],
  ['api.groq.com', 'Groq'],
  ['openrouter.ai/api', 'OpenRouter'],
  ['api.mistral.ai', 'Mistral'],
  ['api.together.xyz', 'Together AI'],
  ['api.deepseek.com', 'DeepSeek'],
  ['api.x.ai', 'xAI'],
  ['api.perplexity.ai', 'Perplexity'],
];

/** The Vercel AI SDK's own calls. The `ai` package alone is too common a name to match on. */
const VERCEL_AI_CALL_RE = /\b(?:streamText|generateText|streamObject|generateObject)\s*\(/;

/**
 * Signs that the handler checks who is calling. Kept broad on purpose: a missed login check only
 * hides a finding, while a false alarm teaches people to ignore the report.
 */
const AUTH_SIGNAL_RE = new RegExp(
  [
    String.raw`\b(?:auth|getServerSession|getSession|getAuth|currentUser|getCurrentUser|getUser|getToken|requireAuth|requireUser|requireSession|withAuth|isAuthenticated|ensureLoggedIn|authenticate|verifyToken|verifySession|verifyJwt|verifyIdToken|jwtVerify|validateRequest|getKindeServerSession)\s*\(`,
    String.raw`\bjwt\.verify\s*\(`,
    // Express and Koa guards such as router.use(auth) or app.use(requireAuth).
    String.raw`\.use\(\s*[\w.]*auth[\w.]*\s*[,)(]`,
    String.raw`\b(?:req|request|ctx|c)\.(?:user|auth|session)\b`,
    // Reading the caller's header, not sending our own key to the AI provider.
    String.raw`headers\s*(?:\.get\(\s*|\[\s*)['"](?:authorization|x-api-key)['"]`,
    String.raw`headers\.authorization\b`,
    String.raw`@clerk/`,
    String.raw`next-auth`,
    String.raw`@auth/`,
    String.raw`@?login_required`,
    String.raw`get_current_user`,
    String.raw`\bIsAuthenticated\b`,
    String.raw`@UseGuards\b`,
    String.raw`\[Authorize\]`,
    String.raw`before_action\s+:authenticate`,
    String.raw`middleware\(\s*\[?\s*['"]auth`,
  ].join('|'),
  'i',
);

const RATE_LIMIT_SIGNAL_RE = /rate[\s_-]?limit|ratelimit|limiter|throttl|slowapi/i;

/** Rate-limit libraries. When one is installed it may guard this route from another file. */
const RATE_LIMIT_PACKAGE_RE =
  /["'\s](?:express-rate-limit|express-slow-down|@upstash\/ratelimit|rate-limiter-flexible|@nestjs\/throttler|hono-rate-limiter|@fastify\/rate-limit|koa-ratelimit|slowapi|flask[-_]limiter|django[-_]ratelimit|fastapi[-_]limiter|rack-attack)\b/i;

const MANIFEST_NAMES = new Set([
  'package.json',
  'requirements.txt',
  'pyproject.toml',
  'pipfile',
  'gemfile',
]);

const JS_SOURCE_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;
const JS_RESOLVE_ENDINGS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const JS_INDEX_ENDINGS = ['/index.ts', '/index.tsx', '/index.js', '/index.jsx'];

const JS_IMPORT_RE =
  /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|^\s*import\s+)(['"])([^'"\n]+)\1/g;
const PY_IMPORT_RE = /^\s*(?:from\s+(\.*[\w.]*)\s+import\b|import\s+([\w.]+(?:\s*,\s*[\w.]+)*))/;

/** A project file that a handler imports, with the line of the import. */
export interface LocalImport {
  readonly relPath: string;
  readonly line: number;
}

/** Where a handler file first calls a paid AI API. */
export interface AiUse {
  readonly line: number;
  readonly provider: string;
}

function providerForJsPackage(specifier: string): string | undefined {
  const exact = JS_AI_PACKAGES.get(specifier);
  if (exact !== undefined) {
    return exact;
  }
  for (const [prefix, provider] of JS_AI_PACKAGE_PREFIXES) {
    if (specifier === prefix || specifier.startsWith(prefix)) {
      return provider;
    }
  }
  return undefined;
}

function providerForPyModule(moduleName: string): string | undefined {
  const parts = moduleName.split('.');
  for (let length = parts.length; length > 0; length -= 1) {
    const provider = PY_AI_MODULES.get(parts.slice(0, length).join('.'));
    if (provider !== undefined) {
      return provider;
    }
  }
  return undefined;
}

function isPython(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.py');
}

/** The lines that are code, numbered from 1. Comment-only lines are left out. */
function codeLines(relPath: string, content: string): { text: string; line: number }[] {
  const lines: { text: string; line: number }[] = [];
  splitLines(content).forEach((text, index) => {
    if (!isCommentLine(text.trim(), relPath)) {
      lines.push({ text, line: index + 1 });
    }
  });
  return lines;
}

/** The module names a file imports, each with the line it is on. */
function importsOf(relPath: string, content: string): { specifier: string; line: number }[] {
  const found: { specifier: string; line: number }[] = [];
  for (const { text, line } of codeLines(relPath, content)) {
    if (isPython(relPath)) {
      const match = PY_IMPORT_RE.exec(text);
      const fromModule = match?.[1];
      const plainModules = match?.[2];
      if (fromModule !== undefined && fromModule !== '') {
        found.push({ specifier: fromModule, line });
      } else if (plainModules !== undefined) {
        for (const name of plainModules.split(',')) {
          found.push({ specifier: name.trim(), line });
        }
      }
      continue;
    }
    for (const match of text.matchAll(JS_IMPORT_RE)) {
      const specifier = match[2];
      if (specifier !== undefined && isLiveCode(text, match.index, relPath)) {
        found.push({ specifier, line });
      }
    }
  }
  return found;
}

/** Finds the first place a file calls a paid AI API, through a package or a direct URL. */
export function findAiUse(relPath: string, content: string): AiUse | undefined {
  for (const { specifier, line } of importsOf(relPath, content)) {
    const provider = isPython(relPath)
      ? providerForPyModule(specifier)
      : providerForJsPackage(specifier);
    if (provider !== undefined) {
      return { line, provider };
    }
  }
  for (const { text, line } of codeLines(relPath, content)) {
    const lower = text.toLowerCase();
    const host = AI_API_HOSTS.find(([needle]) => lower.includes(needle));
    if (host !== undefined) {
      return { line, provider: host[1] };
    }
    if (!isPython(relPath) && VERCEL_AI_CALL_RE.test(text)) {
      return { line, provider: 'the AI SDK' };
    }
  }
  return undefined;
}

/** True when the code checks who is calling: a session, a token or a login guard. */
export function hasAuthSignal(relPath: string, content: string): boolean {
  return codeLines(relPath, content).some(({ text }) => AUTH_SIGNAL_RE.test(text));
}

/** True when the code limits how often it can be called. */
export function hasRateLimitSignal(relPath: string, content: string): boolean {
  return codeLines(relPath, content).some(({ text }) => RATE_LIMIT_SIGNAL_RE.test(text));
}

function joinPosix(dir: string, relative: string): string | undefined {
  const parts = dir === '' ? [] : dir.split('/');
  for (const segment of relative.split('/')) {
    if (segment === '' || segment === '.') {
      continue;
    }
    if (segment === '..') {
      if (parts.length === 0) {
        return undefined;
      }
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join('/');
}

function firstExisting(
  bases: readonly string[],
  endings: readonly string[],
  files: ReadonlySet<string>,
): string | undefined {
  for (const base of bases) {
    for (const ending of endings) {
      if (files.has(`${base}${ending}`)) {
        return `${base}${ending}`;
      }
    }
  }
  return undefined;
}

/**
 * The project files a handler imports: relative imports, the `@/` and `~/` aliases most starters
 * set up, and Python modules. Package imports are not project files and are left out.
 */
export function resolveLocalImports(
  relPath: string,
  content: string,
  files: ReadonlySet<string>,
): LocalImport[] {
  const dir = getDirName(relPath);
  const resolved = new Map<string, number>();
  for (const { specifier, line } of importsOf(relPath, content)) {
    let target: string | undefined;
    if (isPython(relPath)) {
      const dots = /^\.*/.exec(specifier)?.[0].length ?? 0;
      let baseDir: string | undefined = '';
      if (dots > 0) {
        baseDir = dir;
        for (let level = 1; level < dots && baseDir !== undefined; level += 1) {
          baseDir = baseDir === '' ? undefined : getDirName(baseDir);
        }
      }
      const modulePath = specifier.slice(dots).split('.').join('/');
      if (baseDir !== undefined && modulePath !== '') {
        const base = baseDir === '' ? modulePath : `${baseDir}/${modulePath}`;
        target = firstExisting([base], ['.py', '/__init__.py'], files);
      }
    } else {
      const bases: string[] = [];
      if (specifier.startsWith('.')) {
        const joined = joinPosix(dir, specifier);
        if (joined !== undefined) {
          bases.push(joined);
        }
      } else if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
        bases.push(`src/${specifier.slice(2)}`, specifier.slice(2));
      }
      target =
        firstExisting(bases, JS_RESOLVE_ENDINGS, files) ??
        firstExisting(bases, JS_INDEX_ENDINGS, files);
      if (target !== undefined && !JS_SOURCE_RE.test(target)) {
        target = undefined;
      }
    }
    if (target !== undefined && target !== relPath && !resolved.has(target)) {
      resolved.set(target, line);
    }
  }
  return Array.from(resolved, ([target, line]) => ({ relPath: target, line })).sort((a, b) =>
    compareOrdinal(a.relPath, b.relPath),
  );
}

async function readFiles(
  ctx: CheckContext,
  relPaths: readonly string[],
): Promise<{ contents: Map<string, string>; partial: boolean }> {
  const contents = new Map<string, string>();
  const scan = await forEachBoundedFile(ctx, relPaths, ({ relPath, content }) => {
    contents.set(relPath, content);
  });
  return { contents, partial: scan.partial };
}

export const aiEndpointWithoutLimitsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'AI endpoint open to anyone',
  category: 'auth',
  description:
    'Finds API routes and server actions that call a paid AI API (OpenAI, Anthropic, Gemini and others) with no login check and no rate limit, so anyone could run up the bill.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const handlerFiles = Array.from(
      new Set([
        ...ctx.discovery.apiRoutes.map((route) => route.filePath),
        ...ctx.discovery.serverActionFiles,
      ]),
    ).filter((relPath) => !isSkippedRulePath(relPath));
    if (handlerFiles.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no API routes or server actions were found.');
    }

    const projectFiles = new Set(ctx.discovery.projectFiles);
    const manifests = ctx.discovery.projectFiles.filter(
      (relPath) =>
        MANIFEST_NAMES.has(getBaseName(relPath).toLowerCase()) &&
        !relPath.includes('node_modules/'),
    );
    const guardFiles = ctx.discovery.proxyFile !== undefined ? [ctx.discovery.proxyFile] : [];
    const first = await readFiles(ctx, [...handlerFiles, ...manifests, ...guardFiles]);
    throwIfAborted(ctx.signal);

    const manifestText = manifests.map((relPath) => first.contents.get(relPath) ?? '').join('\n');
    if (RATE_LIMIT_PACKAGE_RE.test(manifestText)) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'A rate-limit library is installed, so AI routes may already be limited.',
        'CrashBuddy cannot tell from the files alone which routes the limiter covers. Make sure it covers every route that calls an AI API.',
      );
    }
    // A Next.js middleware (proxy) that checks logins usually guards every API route at once.
    const proxyFile = ctx.discovery.proxyFile;
    const proxyContent = proxyFile !== undefined ? first.contents.get(proxyFile) : undefined;
    const proxyGuards =
      proxyFile !== undefined &&
      proxyContent !== undefined &&
      hasAuthSignal(proxyFile, proxyContent);

    // One level of imports, so `app/api/chat/route.ts` calling `lib/ai.ts` is still seen.
    const helperPaths = new Set<string>();
    const importsByHandler = new Map<string, LocalImport[]>();
    for (const relPath of handlerFiles) {
      const content = first.contents.get(relPath);
      if (content === undefined) {
        continue;
      }
      const local = resolveLocalImports(relPath, content, projectFiles);
      importsByHandler.set(relPath, local);
      for (const helper of local) {
        helperPaths.add(helper.relPath);
      }
    }
    const helpers = await readFiles(
      ctx,
      Array.from(helperPaths).filter((relPath) => !first.contents.has(relPath)),
    );
    const readAny = (relPath: string): string | undefined =>
      first.contents.get(relPath) ?? helpers.contents.get(relPath);

    const findings: ProjectFinding[] = [];
    let aiHandlers = 0;
    for (const relPath of handlerFiles) {
      throwIfAborted(ctx.signal);
      const content = first.contents.get(relPath);
      if (content === undefined || content.includes(IGNORE_MARKER)) {
        continue;
      }
      const related = (importsByHandler.get(relPath) ?? []).flatMap((helper) => {
        const helperContent = readAny(helper.relPath);
        return helperContent !== undefined ? [{ ...helper, content: helperContent }] : [];
      });
      const direct = findAiUse(relPath, content);
      let viaHelper:
        { readonly helper: string; readonly importLine: number; readonly use: AiUse } | undefined;
      for (const file of related) {
        const helperUse = direct === undefined ? findAiUse(file.relPath, file.content) : undefined;
        if (helperUse !== undefined) {
          viaHelper = { helper: file.relPath, importLine: file.line, use: helperUse };
          break;
        }
      }
      const use = direct ?? viaHelper?.use;
      if (use === undefined) {
        continue;
      }
      aiHandlers += 1;
      const everyFile = [{ relPath, content }, ...related];
      const guarded =
        proxyGuards ||
        everyFile.some(
          (file) =>
            hasAuthSignal(file.relPath, file.content) ||
            hasRateLimitSignal(file.relPath, file.content),
        );
      if (guarded) {
        continue;
      }
      const through = viaHelper !== undefined ? ` (through ${viaHelper.helper})` : '';
      const line = direct?.line ?? viaHelper?.importLine ?? 1;
      findings.push({
        relPath,
        line,
        severity: 'medium',
        message: `${relPath}:${String(line)}  calls ${use.provider}${through} with no login check and no rate limit`,
      });
    }

    const partial = first.partial || helpers.partial;
    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        aiHandlers === 0
          ? 'No API route calls a paid AI API.'
          : 'Every route that calls an AI API checks the login or limits how often it runs.',
        `Checked ${String(handlerFiles.length)} route and server action file(s); ${String(aiHandlers)} call an AI API.`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: `Found ${String(findings.length)} route(s) that let anyone use your paid AI API, with no login and no rate limit.`,
      fixHint:
        "Check the login at the top of every route that calls an AI API, add a per-user rate limit (for example @upstash/ratelimit, express-rate-limit or slowapi), and set a monthly spending limit in the AI provider's dashboard.",
      partial,
      extraNotes: [
        'Anyone who finds the URL can call it in a loop and run up your AI bill. If a login or limit is applied in another file, this may be a false alarm: put a crashbuddy-ignore comment in that route file.',
      ],
    });
  },
};
