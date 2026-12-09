import { throwIfAborted } from '../../core/abort.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import {
  filterProjectFiles,
  forEachBoundedFile,
  getBaseName,
  getDirName,
  getPathDepth,
  iterateLines,
  makePassResult,
  makeSkippedResult,
} from './project-files.js';

const CHECK_ID = 'config/dependency-hygiene';
const MAX_MANIFEST_DEPTH = 2;
/** A requirements file with this many unpinned lines or fewer is not worth a finding. */
const UNPINNED_REQUIREMENTS_TOLERANCE = 3;

const NODE_LOCKFILES = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
];
const PYTHON_LOCKFILES = ['Pipfile.lock', 'poetry.lock', 'uv.lock'];

type ManifestKind = 'node' | 'requirements' | 'pipfile' | 'pyproject' | 'composer' | 'gemfile';

function manifestKind(relPath: string): ManifestKind | undefined {
  const name = getBaseName(relPath).toLowerCase();
  if (name === 'package.json') return 'node';
  if (name === 'composer.json') return 'composer';
  if (name === 'gemfile') return 'gemfile';
  if (name === 'pipfile') return 'pipfile';
  if (name === 'pyproject.toml') return 'pyproject';
  if (name.startsWith('requirements') && name.endsWith('.txt')) return 'requirements';
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function dependencyMap(value: unknown): Array<[string, string]> {
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string',
  );
}

function isLooseVersion(version: string): boolean {
  const trimmed = version.trim();
  return (
    trimmed === '' ||
    trimmed === '*' ||
    trimmed.toLowerCase() === 'latest' ||
    /^(?:https?:\/\/|git\+|git:\/\/)/i.test(trimmed)
  );
}

/** True when a lockfile sits in the manifest's folder or in any parent folder (monorepo root). */
function hasLockfile(
  manifestPath: string,
  files: ReadonlySet<string>,
  names: readonly string[],
): boolean {
  let dir = getDirName(manifestPath);
  for (;;) {
    for (const name of names) {
      if (files.has(dir === '' ? name : `${dir}/${name}`)) {
        return true;
      }
    }
    if (dir === '') {
      return false;
    }
    dir = getDirName(dir);
  }
}

function inspectManifest(
  relPath: string,
  kind: ManifestKind,
  content: string,
  files: ReadonlySet<string>,
): ProjectFinding[] {
  const findings: ProjectFinding[] = [];
  const add = (line: number, severity: ProjectFinding['severity'], text: string): void => {
    findings.push({ relPath, line, severity, message: `${relPath}:${String(line)}  ${text}` });
  };

  if (kind === 'node') {
    const pkg = parseObject(content);
    if (pkg === undefined) {
      return findings;
    }
    const deps = [...dependencyMap(pkg['dependencies']), ...dependencyMap(pkg['devDependencies'])];
    if (deps.length === 0) {
      return findings;
    }
    if (!hasLockfile(relPath, files, NODE_LOCKFILES)) {
      add(
        1,
        'medium',
        'no lockfile (package-lock.json, yarn.lock or pnpm-lock.yaml), so installs are not repeatable',
      );
    }
    for (const [name, version] of deps) {
      if (isLooseVersion(version)) {
        add(
          1,
          'low',
          `dependency "${name}" uses an open version ("${version === '' ? 'empty' : version.slice(0, 40)}")`,
        );
      }
    }
  } else if (kind === 'composer') {
    const composer = parseObject(content);
    const required = composer === undefined ? [] : dependencyMap(composer['require']);
    const real = required.filter(([name]) => name !== 'php' && !name.startsWith('ext-'));
    if (real.length > 0 && !hasLockfile(relPath, files, ['composer.lock'])) {
      add(1, 'medium', 'no composer.lock, so installs are not repeatable');
    }
  } else if (kind === 'gemfile') {
    if (/^\s*gem\s+['"]/m.test(content) && !hasLockfile(relPath, files, ['Gemfile.lock'])) {
      add(1, 'medium', 'no Gemfile.lock, so installs are not repeatable');
    }
  } else if (kind === 'pipfile') {
    if (/^\[(?:dev-)?packages\]/m.test(content) && !hasLockfile(relPath, files, PYTHON_LOCKFILES)) {
      add(1, 'medium', 'no Pipfile.lock, so installs are not repeatable');
    }
  } else if (kind === 'pyproject') {
    const usesPoetryOrUv = /^\[tool\.(?:poetry|uv)/m.test(content);
    if (
      usesPoetryOrUv &&
      /dependencies/.test(content) &&
      !hasLockfile(relPath, files, PYTHON_LOCKFILES)
    ) {
      add(1, 'medium', 'no poetry.lock or uv.lock, so installs are not repeatable');
    }
  } else {
    let unpinned = 0;
    let firstLine = 0;
    iterateLines(content, (line, number) => {
      const trimmed = line.trim();
      if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('-')) {
        return;
      }
      if (!/(?:===?|@)/.test(trimmed)) {
        unpinned += 1;
        firstLine = firstLine === 0 ? number : firstLine;
      }
    });
    if (unpinned > UNPINNED_REQUIREMENTS_TOLERANCE) {
      add(firstLine, 'low', `${String(unpinned)} requirement(s) are not pinned with ==`);
    }
  }
  return findings;
}

/** Flags missing lockfiles and loose version ranges across Node, Python, PHP and Ruby projects. */
export const dependencyHygieneCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Dependency hygiene',
  category: 'config',
  description:
    'Checks that dependency manifests have lockfiles and that versions are pinned, so installs are repeatable.',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const manifests = filterProjectFiles(
      ctx.discovery.projectFiles,
      (path) => getPathDepth(path) <= MAX_MANIFEST_DEPTH && manifestKind(path) !== undefined,
    );
    if (manifests.length === 0) {
      return makeSkippedResult(CHECK_ID, startedAt, 'no dependency manifest found');
    }

    const files = new Set(ctx.discovery.projectFiles);
    const findings: ProjectFinding[] = [];
    const scan = await forEachBoundedFile(ctx, manifests, ({ relPath, content }) => {
      throwIfAborted(ctx.signal);
      const kind = manifestKind(relPath);
      if (kind !== undefined) {
        findings.push(...inspectManifest(relPath, kind, content, files));
      }
    });

    if (findings.length === 0) {
      return makePassResult(
        CHECK_ID,
        startedAt,
        'Dependencies look repeatable.',
        `Checked ${String(scan.scannedCount)} manifest file(s).`,
      );
    }
    return buildFailResult(findings, {
      id: CHECK_ID,
      startedAt,
      summary: `Found ${String(findings.length)} dependency hygiene problem(s).`,
      fixHint:
        'Commit your lockfile, pin or bound every version (avoid * and latest), and avoid installing straight from a URL.',
      partial: scan.partial,
    });
  },
};
