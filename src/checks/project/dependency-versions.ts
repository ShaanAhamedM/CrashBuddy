/** One installed package version read from a lockfile. */
export interface InstalledPackage {
  readonly ecosystem: 'npm' | 'PyPI';
  readonly name: string;
  readonly version: string;
  /** The lockfile it came from, relative to the project. */
  readonly source: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const NODE_MODULES_MARK = 'node_modules/';

function addNpmEntry(
  out: Map<string, InstalledPackage>,
  name: string,
  version: unknown,
  source: string,
): void {
  if (name === '' || typeof version !== 'string' || !/^\d[\w.+-]*$/.test(version)) {
    return;
  }
  out.set(`${name}@${version}`, { ecosystem: 'npm', name, version, source });
}

function walkLockV1(
  dependencies: unknown,
  out: Map<string, InstalledPackage>,
  source: string,
  depth = 0,
): void {
  if (!isRecord(dependencies) || depth > 20) {
    return;
  }
  for (const [name, entry] of Object.entries(dependencies)) {
    if (!isRecord(entry)) {
      continue;
    }
    addNpmEntry(out, name, entry['version'], source);
    walkLockV1(entry['dependencies'], out, source, depth + 1);
  }
}

/** Reads exact installed versions from a package-lock.json (lockfile versions 1, 2 and 3). */
export function parsePackageLock(content: string, source: string): InstalledPackage[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // A lockfile that is not valid JSON has nothing we can read.
    return [];
  }
  if (!isRecord(parsed)) {
    return [];
  }
  const out = new Map<string, InstalledPackage>();
  const packages = parsed['packages'];
  if (isRecord(packages)) {
    for (const [key, entry] of Object.entries(packages)) {
      const at = key.lastIndexOf(NODE_MODULES_MARK);
      if (at === -1 || !isRecord(entry) || entry['link'] === true) {
        continue;
      }
      addNpmEntry(out, key.slice(at + NODE_MODULES_MARK.length), entry['version'], source);
    }
  } else {
    walkLockV1(parsed['dependencies'], out, source);
  }
  return Array.from(out.values());
}

const REQUIREMENT_LINE =
  /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*==\s*(\d[\w.+!-]*)\s*(?:[;#\\].*)?$/;

/** Reads pinned versions (`name==1.2.3`) from a requirements.txt. Unpinned lines are ignored. */
export function parseRequirements(content: string, source: string): InstalledPackage[] {
  const out = new Map<string, InstalledPackage>();
  for (const rawLine of content.split(/\r?\n/)) {
    const match = REQUIREMENT_LINE.exec(rawLine.trim());
    const name = match?.[1];
    const version = match?.[2];
    if (name === undefined || version === undefined) {
      continue;
    }
    out.set(`${name.toLowerCase()}@${version}`, {
      ecosystem: 'PyPI',
      name: name.toLowerCase(),
      version,
      source,
    });
  }
  return Array.from(out.values());
}
