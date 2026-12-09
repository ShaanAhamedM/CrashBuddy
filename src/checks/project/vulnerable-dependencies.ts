import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { throwIfAborted } from '../../core/abort.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { buildFailResult, type ProjectFinding } from './findings.js';
import {
  parsePackageLock,
  parseRequirements,
  type InstalledPackage,
} from './dependency-versions.js';
import { lookupVulnerabilities, type OsvOptions } from './osv-client.js';
import { getBaseName, makePassResult, makeSkippedResult } from './project-files.js';

const CHECK_ID = 'config/vulnerable-dependencies';

/** Lockfiles can be large, so they get a higher read limit than source files. */
const MAX_LOCKFILE_BYTES = 12 * 1024 * 1024;
const MAX_PACKAGES = 3000;

function isReadableManifest(relPath: string): boolean {
  const base = getBaseName(relPath);
  return base === 'package-lock.json' || /^requirements[\w.-]*\.txt$/i.test(base);
}

async function readLimited(path: string): Promise<string | undefined> {
  try {
    const info = await stat(path);
    return info.size > MAX_LOCKFILE_BYTES ? undefined : await readFile(path, 'utf8');
  } catch {
    // An unreadable file is the same as no file for this check.
    return undefined;
  }
}

function hasManifest(ctx: CheckContext): boolean {
  return ctx.discovery.projectFiles.some(isReadableManifest);
}

export function makeVulnerableDependenciesCheck(osv: OsvOptions = {}): CheckPlugin {
  return {
    id: CHECK_ID,
    name: 'Known-vulnerable dependencies (online)',
    category: 'config',
    description:
      'Looks up the exact package versions in your lockfile on osv.dev and reports known vulnerabilities. Only runs with --online, and sends package names and versions only.',
    requiresServer: false,
    appliesTo: (ctx: CheckContext): boolean => ctx.allowOnlineLookups === true && hasManifest(ctx),
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      if (ctx.allowOnlineLookups !== true) {
        return makeSkippedResult(
          CHECK_ID,
          startedAt,
          'online lookups are off (run with --online to send package names and versions to osv.dev)',
        );
      }

      const manifests = ctx.discovery.projectFiles.filter(isReadableManifest).sort();
      const packages = new Map<string, InstalledPackage>();
      for (const relPath of manifests) {
        throwIfAborted(ctx.signal);
        const content = await readLimited(join(ctx.discovery.rootDir, relPath));
        if (content === undefined) {
          continue;
        }
        const found =
          getBaseName(relPath) === 'package-lock.json'
            ? parsePackageLock(content, relPath)
            : parseRequirements(content, relPath);
        for (const item of found) {
          packages.set(`${item.ecosystem}:${item.name}@${item.version}`, item);
        }
      }
      if (packages.size === 0) {
        return makeSkippedResult(
          CHECK_ID,
          startedAt,
          'no exact package versions found (needs a package-lock.json or pinned requirements.txt)',
        );
      }

      const all = Array.from(packages.values());
      const capped = all.length > MAX_PACKAGES;
      const outcome = await lookupVulnerabilities(all.slice(0, MAX_PACKAGES), {
        ...osv,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      throwIfAborted(ctx.signal);
      if (!outcome.ok) {
        return makeSkippedResult(CHECK_ID, startedAt, outcome.reason);
      }

      const notes = [
        `Checked ${String(Math.min(all.length, MAX_PACKAGES))} package version(s) on osv.dev.`,
        ...(capped ? [`Only the first ${String(MAX_PACKAGES)} were checked.`] : []),
      ];
      if (outcome.vulnerable.length === 0) {
        return makePassResult(
          CHECK_ID,
          startedAt,
          'No known vulnerabilities in the locked dependency versions.',
          notes.join('\n'),
        );
      }

      const findings: ProjectFinding[] = outcome.vulnerable.map((item) => {
        const ids = item.ids.slice(0, 3).join(', ');
        const more = item.ids.length > 3 ? ` and ${String(item.ids.length - 3)} more` : '';
        const what = item.summary === '' ? '' : `: ${item.summary}`;
        return {
          relPath: item.package.source,
          line: 1,
          severity: item.severity,
          message: `${item.package.name}@${item.package.version}  ${ids}${more}${what}`,
        };
      });
      return buildFailResult(findings, {
        id: CHECK_ID,
        startedAt,
        summary: `Found ${String(outcome.vulnerable.length)} dependency version(s) with known vulnerabilities.`,
        fixHint:
          'Update each listed package to a fixed version (the advisory id on osv.dev names it), reinstall to refresh the lockfile, and run your tests. Packages you only get through another package may need that package updated.',
        partial: capped,
        extraNotes: notes,
      });
    },
  };
}

export const vulnerableDependenciesCheck: CheckPlugin = makeVulnerableDependenciesCheck();
