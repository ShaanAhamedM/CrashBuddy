/**
 * Works out which project file an import points at, by reading code, not running it. Used to
 * follow a route file to the helper it calls, and a router to the file that mounts it.
 *
 * Covered: relative imports, the `@/` and `~/` aliases most starters set up, and Python modules
 * (absolute from the project root, and relative with leading dots). Package imports are not project
 * files and resolve to nothing. tsconfig `paths` other than `@/` and `~/` are not read.
 */

const JS_RESOLVE_ENDINGS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'];
const JS_INDEX_ENDINGS = ['/index.ts', '/index.tsx', '/index.js', '/index.jsx', '/index.mjs'];
const JS_SOURCE_RE = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/i;

function dirOf(relPath: string): string {
  const slash = relPath.lastIndexOf('/');
  return slash === -1 ? '' : relPath.slice(0, slash);
}

function isPythonFile(relPath: string): boolean {
  return relPath.toLowerCase().endsWith('.py');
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

function resolveJs(
  fromFile: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | undefined {
  const bases: string[] = [];
  if (specifier.startsWith('.')) {
    const joined = joinPosix(dirOf(fromFile), specifier);
    if (joined !== undefined) {
      bases.push(joined);
    }
  } else if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    bases.push(`src/${specifier.slice(2)}`, specifier.slice(2));
  }
  const target =
    firstExisting(bases, JS_RESOLVE_ENDINGS, files) ??
    firstExisting(bases, JS_INDEX_ENDINGS, files);
  return target !== undefined && JS_SOURCE_RE.test(target) ? target : undefined;
}

function resolvePython(
  fromFile: string,
  moduleName: string,
  files: ReadonlySet<string>,
): string | undefined {
  const dots = /^\.*/.exec(moduleName)?.[0].length ?? 0;
  let baseDir: string | undefined = '';
  if (dots > 0) {
    baseDir = dirOf(fromFile);
    for (let level = 1; level < dots && baseDir !== undefined; level += 1) {
      baseDir = baseDir === '' ? undefined : dirOf(baseDir);
    }
  }
  const modulePath = moduleName.slice(dots).split('.').join('/');
  if (baseDir === undefined) {
    return undefined;
  }
  if (modulePath === '') {
    // `from . import x`: the package itself.
    return firstExisting([baseDir === '' ? '__init__' : `${baseDir}/__init__`], ['.py'], files);
  }
  const base = baseDir === '' ? modulePath : `${baseDir}/${modulePath}`;
  return firstExisting([base], ['.py', '/__init__.py'], files);
}

/**
 * The project file `specifier` points at when imported from `fromFile`, or undefined for a package
 * or a file that is not in `files`. For Python, `specifier` is a dotted module name.
 */
export function resolveLocalModule(
  fromFile: string,
  specifier: string,
  files: ReadonlySet<string>,
): string | undefined {
  const target = isPythonFile(fromFile)
    ? resolvePython(fromFile, specifier, files)
    : resolveJs(fromFile, specifier, files);
  return target === fromFile ? undefined : target;
}

const JS_DEFAULT_IMPORT_RE =
  /^\s*import\s+(?:([A-Za-z_$][\w$]*)\s*,?\s*)?(?:\*\s+as\s+([A-Za-z_$][\w$]*)\s*)?(?:\{([^}]*)\}\s*)?from\s*(['"])([^'"\n]+)\4/gm;
const JS_REQUIRE_RE =
  /\b(?:const|let|var)\s+(?:([A-Za-z_$][\w$]*)|\{([^}]*)\})\s*=\s*require\s*\(\s*(['"])([^'"\n]+)\3\s*\)/g;
const PY_FROM_IMPORT_RE = /^\s*from\s+(\.*[\w.]*)\s+import\s+\(?([^)\n#]+)\)?/gm;
const PY_IMPORT_AS_RE = /^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm;

/** `a`, `b as c` and `b: c` lists, as [imported name, local name] pairs. */
function namedList(list: string, separator: RegExp): [string, string][] {
  return list
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .flatMap((item): [string, string][] => {
      const parts = item.split(separator).map((part) => part.trim());
      const imported = parts[0];
      const local = parts[1] ?? imported;
      return imported !== undefined && local !== undefined && /^[\w$]+$/.test(local)
        ? [[imported, local]]
        : [];
    });
}

/**
 * Local names a file binds to project files, such as `const ai = require('./routes/ai')` or
 * `from app.routes import users`. Names bound to packages are left out.
 */
export function localImportBindings(
  relPath: string,
  content: string,
  files: ReadonlySet<string>,
): Map<string, string> {
  const bindings = new Map<string, string>();
  const bind = (name: string | undefined, target: string | undefined): void => {
    if (name !== undefined && target !== undefined && !bindings.has(name)) {
      bindings.set(name, target);
    }
  };

  if (isPythonFile(relPath)) {
    for (const match of content.matchAll(PY_FROM_IMPORT_RE)) {
      const moduleName = match[1] ?? '';
      for (const [imported, local] of namedList(match[2] ?? '', /\s+as\s+/)) {
        // `from app.routes import users` may name a module (users.py) or a name inside routes.
        const submodule = moduleName.endsWith('.')
          ? `${moduleName}${imported}`
          : `${moduleName}.${imported}`;
        bind(
          local,
          resolveLocalModule(relPath, submodule, files) ??
            resolveLocalModule(relPath, moduleName, files),
        );
      }
    }
    for (const match of content.matchAll(PY_IMPORT_AS_RE)) {
      const moduleName = match[1] ?? '';
      bind(match[2] ?? moduleName.split('.')[0], resolveLocalModule(relPath, moduleName, files));
    }
    return bindings;
  }

  for (const match of content.matchAll(JS_DEFAULT_IMPORT_RE)) {
    const target = resolveLocalModule(relPath, match[5] ?? '', files);
    bind(match[1], target);
    bind(match[2], target);
    for (const [, local] of namedList(match[3] ?? '', /\s+as\s+/)) {
      bind(local, target);
    }
  }
  for (const match of content.matchAll(JS_REQUIRE_RE)) {
    const target = resolveLocalModule(relPath, match[4] ?? '', files);
    bind(match[1], target);
    for (const [, local] of namedList(match[2] ?? '', /\s*:\s*/)) {
      bind(local, target);
    }
  }
  return bindings;
}
