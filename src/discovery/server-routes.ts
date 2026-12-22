import type { DiscoveredApiRoute, HttpMethod } from '../types/discovery.js';
import { localImportBindings, resolveLocalModule } from './local-imports.js';

/**
 * Finds the web addresses a project answers by reading its route code, for stacks other than
 * Next.js: Express and friends, NestJS, Flask, FastAPI, Django, Laravel, Rails, Go and Spring.
 *
 * A router mounted from another file (`app.use('/api', router)`, FastAPI `include_router` and
 * Flask `register_blueprint` with a prefix) gets that prefix when the mount names an imported file.
 *
 * This is reading code, not running it, so routes built at run time (loops, config files, a
 * router defined and mounted in the same file) can be missed, and the checks that need routes say so when they
 * find none. Dynamic parts are written the Next.js way (`/users/[id]`) so every check handles
 * them in one way.
 */

export interface ServerRoute {
  readonly urlPath: string;
  readonly methods: readonly HttpMethod[];
  readonly filePath: string;
}

const MAX_ROUTES = 300;
const MAX_PATH_LENGTH = 200;
const SAFE_PATH_RE = /^\/[\w\-./[\]~%@+]*$/;
const ALL_COMMON: readonly HttpMethod[] = ['GET', 'POST'];

const SOURCE_ENDINGS = ['.js', '.mjs', '.cjs', '.ts', '.py', '.php', '.rb', '.go', '.java'];

/** True for files that may declare routes. Tests, type files and front-end files are left out. */
export function mayDeclareRoutes(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (!SOURCE_ENDINGS.some((ending) => lower.endsWith(ending)) || lower.endsWith('.d.ts')) {
    return false;
  }
  if (
    /(?:^|\/)(?:tests?|__tests__|spec|specs|e2e|cypress|fixtures?|examples?|docs?|migrations)\//.test(
      lower,
    )
  ) {
    return false;
  }
  return !/\.(?:test|spec)\.[a-z]+$/.test(lower) && !/(?:^|\/)test_[^/]+\.py$/.test(lower);
}

/** Turns `:id`, `{id}`, `<int:id>`, `<id>` and `*` into `[id]`, and tidies slashes. */
export function toRoutePath(raw: string, prefix = ''): string | undefined {
  const joined = `/${prefix}/${raw}`;
  const segments = joined
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => {
      const named =
        /^:(\w+)\??$/.exec(segment) ??
        /^\{(\w+)[^}]*\}$/.exec(segment) ??
        /^<(?:[\w.]+:)?(\w+)>$/.exec(segment);
      if (named?.[1] !== undefined) {
        return `[${named[1]}]`;
      }
      return segment === '*' || segment === '**' ? '[slug]' : segment;
    });
  const path = `/${segments.join('/')}`;
  if (path.length > MAX_PATH_LENGTH || !SAFE_PATH_RE.test(path) || path.includes('${')) {
    return undefined;
  }
  return path;
}

type Add = (path: string | undefined, methods: readonly HttpMethod[]) => void;

function methodOf(word: string): HttpMethod | undefined {
  const upper = word.toUpperCase();
  return upper === 'GET' ||
    upper === 'POST' ||
    upper === 'PUT' ||
    upper === 'PATCH' ||
    upper === 'DELETE' ||
    upper === 'HEAD'
    ? upper
    : undefined;
}

function methodsFor(word: string): readonly HttpMethod[] {
  if (word.toLowerCase() === 'all' || word.toLowerCase() === 'any') {
    return ALL_COMMON;
  }
  const single = methodOf(word);
  return single === undefined ? [] : [single];
}

function eachMatch(regex: RegExp, text: string, visit: (match: RegExpExecArray) => void): void {
  const pattern = new RegExp(
    regex.source,
    regex.flags.includes('g') ? regex.flags : `${regex.flags}g`,
  );
  let match = pattern.exec(text);
  while (match !== null) {
    visit(match);
    match = pattern.exec(text);
  }
}

// --- JavaScript and TypeScript -------------------------------------------------------------

/** app.get('/x'), router.post("/x"), fastify.put(`/x`). Axios-style `api.get` is left out on purpose. */
const EXPRESS_CALL_RE =
  /\b(?:app|server|router|fastify|[A-Za-z_$][\w$]*(?:Router|App))\s*\.\s*(get|post|put|patch|delete|head|all)\s*\(\s*(['"`])(\/[^'"`\s]*)\2/g;
const EXPRESS_ROUTE_CHAIN_RE = /\.\s*route\s*\(\s*(['"`])(\/[^'"`\s]*)\1\s*\)([^;]*)/g;

function fromJavaScript(content: string, add: Add): void {
  eachMatch(EXPRESS_CALL_RE, content, (match) => {
    add(toRoutePath(match[3] ?? ''), methodsFor(match[1] ?? ''));
  });
  eachMatch(EXPRESS_ROUTE_CHAIN_RE, content, (match) => {
    const methods: HttpMethod[] = [];
    eachMatch(/\.\s*(get|post|put|patch|delete)\s*\(/g, match[3] ?? '', (inner) => {
      methods.push(...methodsFor(inner[1] ?? ''));
    });
    add(toRoutePath(match[2] ?? ''), methods);
  });
  // NestJS: @Controller('users') with @Get(':id') on its methods.
  const controller = /@Controller\(\s*(?:(['"`])([^'"`]*)\1)?\s*\)/.exec(content);
  if (controller !== null) {
    const prefix = controller[2] ?? '';
    eachMatch(
      /@(Get|Post|Put|Patch|Delete)\(\s*(?:(['"`])([^'"`]*)\2)?\s*\)/g,
      content,
      (match) => {
        add(toRoutePath(match[3] ?? '', prefix), methodsFor(match[1] ?? ''));
      },
    );
  }
}

// --- Python --------------------------------------------------------------------------------

function fromPython(relPath: string, content: string, add: Add, djangoPrefix: string): void {
  const filePrefix =
    /(?:APIRouter|Blueprint)\s*\([^)]*?(?:prefix|url_prefix)\s*=\s*(['"])([^'"]*)\1/.exec(
      content,
    )?.[2] ?? '';
  eachMatch(
    /@\w+(?:\.\w+)*\.(route|get|post|put|patch|delete)\(\s*(['"])([^'"]+)\2([^)]*)\)/g,
    content,
    (match) => {
      const verb = match[1] ?? '';
      if (verb === 'route') {
        const listed = /methods\s*=\s*[[(]([^\])]*)[\])]/.exec(match[4] ?? '')?.[1];
        const methods =
          listed === undefined
            ? (['GET'] as const)
            : Array.from(listed.matchAll(/['"](\w+)['"]/g), (item) => item[1] ?? '').flatMap(
                methodsFor,
              );
        add(toRoutePath(match[3] ?? '', filePrefix), methods);
      } else {
        add(toRoutePath(match[3] ?? '', filePrefix), methodsFor(verb));
      }
    },
  );
  if (relPath.toLowerCase().endsWith('urls.py')) {
    eachMatch(
      /\b(?:path|re_path|url)\(\s*r?(['"])([^'"]*)\1\s*,\s*(?!include)/g,
      content,
      (match) => {
        let raw = match[2] ?? '';
        raw = raw
          .replace(/^\^/, '')
          .replace(/\$$/, '')
          .replace(/\(\?P<(\w+)>[^)]*\)/g, '[$1]');
        if (/[()\\?*+|]/.test(raw.replace(/\[\w+\]/g, ''))) {
          return;
        }
        add(toRoutePath(raw, djangoPrefix), ALL_COMMON);
      },
    );
  }
}

/** Maps a Django app folder to the URL prefix its urls are included under. */
function djangoPrefixes(files: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  const found = new Map<string, string>();
  for (const [path, content] of files) {
    if (!path.toLowerCase().endsWith('urls.py')) {
      continue;
    }
    eachMatch(
      /\bpath\(\s*r?(['"])([^'"]*)\1\s*,\s*include\(\s*(['"])([\w.]+)\3/g,
      content,
      (match) => {
        const moduleFolder = (match[4] ?? '').split('.').slice(0, -1).join('/');
        if (moduleFolder !== '') {
          found.set(moduleFolder, match[2] ?? '');
        }
      },
    );
  }
  return found;
}

// --- PHP (Laravel), Ruby (Rails), Go, Java (Spring) -----------------------------------------

function fromLaravel(relPath: string, content: string, add: Add): void {
  const lower = relPath.toLowerCase();
  if (!lower.includes('routes/') || !lower.endsWith('.php')) {
    return;
  }
  const prefix = lower.endsWith('api.php') ? 'api' : '';
  eachMatch(/Route::(get|post|put|patch|delete|any)\(\s*(['"])([^'"]*)\2/g, content, (match) => {
    add(toRoutePath(match[3] ?? '', prefix), methodsFor(match[1] ?? ''));
  });
}

function fromRails(relPath: string, content: string, add: Add): void {
  if (!relPath.toLowerCase().endsWith('config/routes.rb')) {
    return;
  }
  eachMatch(/^\s*(get|post|put|patch|delete)\s+(['"])([^'"]+)\2/gm, content, (match) => {
    add(toRoutePath(match[3] ?? ''), methodsFor(match[1] ?? ''));
  });
  eachMatch(/^\s*resources?\s+:(\w+)/gm, content, (match) => {
    const name = match[1] ?? '';
    add(toRoutePath(name), ['GET', 'POST']);
    add(toRoutePath(`${name}/:id`), ['GET', 'PUT', 'PATCH', 'DELETE']);
  });
}

function fromGo(content: string, add: Add): void {
  eachMatch(
    /\.\s*(?:HandleFunc|Handle)\(\s*"(?:(GET|POST|PUT|PATCH|DELETE)\s+)?(\/[^"\s]*)"/g,
    content,
    (match) => {
      add(toRoutePath(match[2] ?? ''), match[1] === undefined ? ALL_COMMON : methodsFor(match[1]));
    },
  );
  eachMatch(
    /\b\w+\.(GET|POST|PUT|PATCH|DELETE|Get|Post|Put|Patch|Delete)\(\s*"(\/[^"\s]*)"/g,
    content,
    (match) => {
      add(toRoutePath(match[2] ?? ''), methodsFor(match[1] ?? ''));
    },
  );
}

function fromSpring(content: string, add: Add): void {
  if (!/@(?:RestController|Controller)\b/.test(content)) {
    return;
  }
  const classPrefix =
    /@RequestMapping\(\s*(?:(?:value|path)\s*=\s*)?"([^"]*)"\s*\)\s*(?:public\s+)?(?:class|@)/.exec(
      content,
    )?.[1] ?? '';
  eachMatch(
    /@(Get|Post|Put|Patch|Delete)Mapping(?:\(\s*(?:(?:value|path)\s*=\s*)?"([^"]*)"[^)]*\))?/g,
    content,
    (match) => {
      add(toRoutePath(match[2] ?? '', classPrefix), methodsFor(match[1] ?? ''));
    },
  );
}

// --- Prefixes from the file that mounts a router -------------------------------------------

/** Most levels of routers mounted inside routers that are followed. */
const MAX_MOUNT_DEPTH = 5;

interface Mount {
  readonly parent: string;
  readonly path: string;
}

/** `app.use('/api', ...)`, `router.use("/v1", ...)`: the arguments start right after the comma. */
const JS_MOUNT_RE = /\b[A-Za-z_$][\w$]*\s*\.\s*use\s*\(\s*(['"`])(\/[^'"`\s]*)\1\s*,/g;
const PY_MOUNT_RE =
  /\.(include_router|register_blueprint)\(\s*([\w.]+)\s*((?:,[^()]*(?:\([^()]*\))?)*)\)/g;

/** The text up to the bracket that closes the call, split into top-level arguments. */
function argumentsUntilClose(text: string, start: number): string[] {
  const args: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let current = '';
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (quote !== undefined) {
      current += char;
      if (char === '\\') {
        current += text.charAt(index + 1);
        index += 1;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }
    if (char === "'" || char === '"' || char === '`') {
      quote = char;
    } else if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      if (depth === 0) {
        args.push(current.trim());
        return args;
      }
      depth -= 1;
    } else if (char === ',' && depth === 0) {
      args.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  return [];
}

function mountedFileJs(
  relPath: string,
  lastArgument: string,
  bindings: ReadonlyMap<string, string>,
  files: ReadonlySet<string>,
): string | undefined {
  const required = /^require\s*\(\s*(['"])([^'"]+)\1\s*\)$/.exec(lastArgument);
  if (required !== null) {
    return resolveLocalModule(relPath, required[2] ?? '', files);
  }
  return /^[A-Za-z_$][\w$]*$/.test(lastArgument) ? bindings.get(lastArgument) : undefined;
}

/** For each file mounted by another file, where it is mounted and under which path. */
function findMounts(files: ReadonlyMap<string, string>): Map<string, Mount[]> {
  const names = new Set(files.keys());
  const mounts = new Map<string, Mount[]>();
  const record = (child: string | undefined, mount: Mount): void => {
    if (child === undefined || child === mount.parent) {
      return;
    }
    const list = mounts.get(child) ?? [];
    list.push(mount);
    mounts.set(child, list);
  };
  for (const [relPath, content] of files) {
    const lower = relPath.toLowerCase();
    const isJs = /\.(?:js|mjs|cjs|ts)$/.test(lower);
    const isPy = lower.endsWith('.py');
    if ((!isJs && !isPy) || !/\.(?:use|include_router|register_blueprint)\s*\(/.test(content)) {
      continue;
    }
    const bindings = localImportBindings(relPath, content, names);
    if (isJs) {
      eachMatch(JS_MOUNT_RE, content, (match) => {
        const args = argumentsUntilClose(content, match.index + match[0].length);
        const last = args[args.length - 1];
        if (last !== undefined) {
          record(mountedFileJs(relPath, last, bindings, names), {
            parent: relPath,
            path: match[2] ?? '',
          });
        }
      });
    } else {
      eachMatch(PY_MOUNT_RE, content, (match) => {
        const keyword = match[1] === 'register_blueprint' ? 'url_prefix' : 'prefix';
        const prefix = new RegExp(`\\b${keyword}\\s*=\\s*(['"])([^'"]*)\\1`).exec(match[3] ?? '');
        const head = (match[2] ?? '').split('.')[0] ?? '';
        record(bindings.get(head), { parent: relPath, path: prefix?.[2] ?? '' });
      });
    }
  }
  return mounts;
}

/** Every full prefix a file's routes live under: '' when nothing mounts it. */
function prefixesFor(
  relPath: string,
  mounts: ReadonlyMap<string, readonly Mount[]>,
  depth = 0,
): string[] {
  const direct = mounts.get(relPath);
  if (direct === undefined || depth >= MAX_MOUNT_DEPTH) {
    return [''];
  }
  const all = new Set<string>();
  for (const mount of direct) {
    for (const parentPrefix of prefixesFor(mount.parent, mounts, depth + 1)) {
      all.add(`${parentPrefix}/${mount.path}`.replace(/\/+/g, '/').replace(/\/$/, ''));
    }
  }
  return Array.from(all);
}

/**
 * Reads the given files (path to content) and returns the routes found, merged by address.
 * The caller decides which files to read; `mayDeclareRoutes` is the filter to use.
 */
export function extractServerRoutes(files: ReadonlyMap<string, string>): ServerRoute[] {
  const merged = new Map<string, { methods: Set<HttpMethod>; filePath: string }>();
  const prefixes = djangoPrefixes(files);
  const mounts = findMounts(files);
  for (const [relPath, content] of files) {
    if (merged.size >= MAX_ROUTES) {
      break;
    }
    const addOne = (path: string, methods: readonly HttpMethod[]): void => {
      if (merged.size >= MAX_ROUTES) {
        return;
      }
      const entry = merged.get(path) ?? { methods: new Set<HttpMethod>(), filePath: relPath };
      for (const method of methods) {
        entry.methods.add(method);
      }
      merged.set(path, entry);
    };
    const mountPrefixes = prefixesFor(relPath, mounts);
    const add: Add = (path, methods) => {
      if (path === undefined || methods.length === 0) {
        return;
      }
      for (const mountPrefix of mountPrefixes) {
        const full = mountPrefix === '' ? path : toRoutePath(path, mountPrefix);
        if (full !== undefined) {
          addOne(full, methods);
        }
      }
    };
    const lower = relPath.toLowerCase();
    if (/\.(?:js|mjs|cjs|ts)$/.test(lower)) {
      fromJavaScript(content, add);
    } else if (lower.endsWith('.py')) {
      const folder = relPath.split('/').slice(0, -1).join('/');
      fromPython(relPath, content, add, prefixes.get(folder) ?? '');
    } else if (lower.endsWith('.php')) {
      fromLaravel(relPath, content, add);
    } else if (lower.endsWith('.rb')) {
      fromRails(relPath, content, add);
    } else if (lower.endsWith('.go')) {
      fromGo(content, add);
    } else if (lower.endsWith('.java')) {
      fromSpring(content, add);
    }
  }
  return Array.from(merged.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([urlPath, entry]) => ({
      urlPath,
      methods: Array.from(entry.methods),
      filePath: entry.filePath,
    }));
}

/** The shape the checks already use. Methods are explicit, which is what router "app" means. */
export function toApiRoutes(routes: readonly ServerRoute[]): DiscoveredApiRoute[] {
  return routes.map((route) => ({
    urlPath: route.urlPath,
    filePath: route.filePath,
    router: 'app',
    methods: route.methods,
  }));
}
