import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isEntryPoint } from '../src/core/is-entry-point.js';
import { getFsErrorCode } from '../src/discovery/fs-utils.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const UNSUPPORTED_SYMLINK_ERROR_CODES = new Set([
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EROFS',
]);

function supportsFileSymlinks(): boolean {
  const probeDir = mkdtempSync(join(tmpdir(), 'crashbuddy-entry-symlink-probe-'));
  const targetFile = join(probeDir, 'target.js');
  try {
    writeFileSync(targetFile, '', 'utf8');
    symlinkSync(targetFile, join(probeDir, 'link.js'), 'file');
    return true;
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code !== undefined && UNSUPPORTED_SYMLINK_ERROR_CODES.has(code)) {
      return false;
    }
    throw new Error(`Unexpected error probing file symlink support: ${String(code ?? error)}`, {
      cause: error,
    });
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const canCreateFileSymlinks = supportsFileSymlinks();

afterEach(async () => {
  await cleanupTempDirs();
});

describe('isEntryPoint', () => {
  it('returns true when argv[1] and moduleUrl point to the same file', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
      'dir with spaces/cli.js': 'export {};\n',
    });

    const cliPath = join(root, 'dist', 'cli.js');
    const cliUrl = pathToFileURL(cliPath).href;
    expect(isEntryPoint(cliUrl, cliPath)).toBe(true);

    // Simulates Windows .cmd shim invocations containing literal parent-dir traversal segments.
    const binDir = join(root, 'node_modules', '.bin');
    await mkdir(binDir, { recursive: true });
    const shimTargetPath = `${binDir}${sep}..${sep}..${sep}dist${sep}cli.js`;
    expect(shimTargetPath).toContain(`${sep}..${sep}`);
    expect(isEntryPoint(cliUrl, shimTargetPath)).toBe(true);

    // Percent-encoded spaces in file:// URLs still match the literal filesystem path.
    const spacedPath = join(root, 'dir with spaces', 'cli.js');
    expect(isEntryPoint(pathToFileURL(spacedPath).href, spacedPath)).toBe(true);
  });

  // Requires OS permission to create file symlinks (Windows without Developer Mode/admin throws EPERM).
  it.skipIf(!canCreateFileSymlinks)(
    'returns true when argv[1] is a symlink pointing to the module file',
    async () => {
      const root = await createTempDir();
      await writeFixtureFiles(root, {
        'pkg/dist/cli.js': 'export {};\n',
      });
      const binDir = join(root, 'node_modules', '.bin');
      await mkdir(binDir, { recursive: true });

      const realCliPath = join(root, 'pkg', 'dist', 'cli.js');
      const binSymlinkPath = join(binDir, 'crashbuddy');
      await symlink(realCliPath, binSymlinkPath, 'file');

      expect(isEntryPoint(pathToFileURL(realCliPath).href, binSymlinkPath)).toBe(true);
      expect(isEntryPoint(pathToFileURL(binSymlinkPath).href, realCliPath)).toBe(true);
    },
  );

  it('compares canonicalized paths returned by the realpath resolver', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
    });
    const realCliPath = join(root, 'dist', 'cli.js');
    const virtualBinPath = join(root, 'bin', 'crashbuddy');

    const stubRealpath = (candidate: string): string => {
      if (candidate === virtualBinPath || candidate === realCliPath) {
        return realCliPath;
      }
      return candidate;
    };

    expect(isEntryPoint(pathToFileURL(realCliPath).href, virtualBinPath, stubRealpath)).toBe(true);
  });

  it('resolves extensionless argv[1] paths against .js, .mjs, and .cjs candidates on disk', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
      'dist/esm-only.mjs': 'export {};\n',
      'dist/cjs-only.cjs': 'module.exports = {};\n',
      'dist/tool.v2.js': 'export {};\n',
    });

    const jsPath = join(root, 'dist', 'cli.js');
    expect(isEntryPoint(pathToFileURL(jsPath).href, join(root, 'dist', 'cli'))).toBe(true);

    const mjsPath = join(root, 'dist', 'esm-only.mjs');
    expect(isEntryPoint(pathToFileURL(mjsPath).href, join(root, 'dist', 'esm-only'))).toBe(true);

    const cjsPath = join(root, 'dist', 'cjs-only.cjs');
    expect(isEntryPoint(pathToFileURL(cjsPath).href, join(root, 'dist', 'cjs-only'))).toBe(true);

    const dottedStemPath = join(root, 'dist', 'tool.v2.js');
    expect(isEntryPoint(pathToFileURL(dottedStemPath).href, join(root, 'dist', 'tool.v2'))).toBe(
      true,
    );
  });

  it('accepts the first existing candidate in Node extension order (.js, .mjs, .cjs)', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
      'dist/cli.mjs': 'export {};\n',
      'dist/exact': 'export {};\n',
      'dist/exact.js': 'export {};\n',
    });

    const extensionlessCli = join(root, 'dist', 'cli');
    expect(isEntryPoint(pathToFileURL(join(root, 'dist', 'cli.js')).href, extensionlessCli)).toBe(
      true,
    );
    expect(isEntryPoint(pathToFileURL(join(root, 'dist', 'cli.mjs')).href, extensionlessCli)).toBe(
      false,
    );

    // When the literal entry path exists, extension candidates are not used.
    const exactEntry = join(root, 'dist', 'exact');
    expect(isEntryPoint(pathToFileURL(exactEntry).href, exactEntry)).toBe(true);
    expect(isEntryPoint(pathToFileURL(join(root, 'dist', 'exact.js')).href, exactEntry)).toBe(
      false,
    );

    // Verify exact probe order and early stop with an injected realpath resolver.
    const probed: string[] = [];
    const targetMjs = join(root, 'virtual', 'entry.mjs');
    const extensionlessVirtual = join(root, 'virtual', 'entry');
    const stubRealpath = (candidate: string): string => {
      probed.push(candidate);
      if (candidate === targetMjs) {
        return targetMjs;
      }
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };

    expect(
      isEntryPoint(
        pathToFileURL(targetMjs).href,
        extensionlessVirtual,
        stubRealpath,
        (candidate) => candidate === targetMjs,
      ),
    ).toBe(true);
    expect(probed).toEqual([
      extensionlessVirtual,
      `${extensionlessVirtual}.js`,
      `${extensionlessVirtual}.mjs`,
      targetMjs,
    ]);
  });

  it('returns false when an extensionless argv[1] matches no candidate', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
    });
    const cliUrl = pathToFileURL(join(root, 'dist', 'cli.js')).href;

    expect(isEntryPoint(cliUrl, join(root, 'dist', 'no-such-entry'))).toBe(false);

    // Trailing slash must not probe `<path>/.js`.
    const trailingSlashEntry = `${join(root, 'virtual', 'dir')}/`;
    const hiddenJsPath = join(root, 'virtual', 'dir', '.js');
    const trailingProbed: string[] = [];
    const trailingStub = (candidate: string): string => {
      trailingProbed.push(candidate);
      if (candidate === `${trailingSlashEntry}.js` || candidate === hiddenJsPath) {
        return hiddenJsPath;
      }
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };
    expect(
      isEntryPoint(pathToFileURL(hiddenJsPath).href, trailingSlashEntry, trailingStub, () => true),
    ).toBe(false);
    expect(trailingProbed).toEqual([trailingSlashEntry]);

    // Verify all candidates are probed before returning false via injected resolver.
    const probed: string[] = [];
    const missingBase = join(root, 'virtual', 'missing');
    const alwaysMissing = (candidate: string): string => {
      probed.push(candidate);
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };

    expect(isEntryPoint(cliUrl, missingBase, alwaysMissing)).toBe(false);
    expect(probed).toEqual([
      missingBase,
      `${missingBase}.js`,
      `${missingBase}.mjs`,
      `${missingBase}.cjs`,
      `${missingBase}.ts`,
      `${missingBase}.mts`,
      `${missingBase}.cts`,
    ]);
  });

  it('returns false when argv[1] points to a different existing file', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
      'tests/runner.js': 'export {};\n',
    });

    const cliUrl = pathToFileURL(join(root, 'dist', 'cli.js')).href;
    const otherPath = join(root, 'tests', 'runner.js');
    expect(isEntryPoint(cliUrl, otherPath)).toBe(false);
  });

  it('returns false when argv[1] is undefined, empty, missing, or synthetic', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
    });
    const cliUrl = pathToFileURL(join(root, 'dist', 'cli.js')).href;

    expect(isEntryPoint(cliUrl, undefined)).toBe(false);
    expect(isEntryPoint(cliUrl, '')).toBe(false);
    expect(isEntryPoint(cliUrl, '[eval]')).toBe(false);
    expect(isEntryPoint(cliUrl, '-')).toBe(false);
    expect(isEntryPoint(cliUrl, join(root, 'dist', 'does-not-exist.js'))).toBe(false);
    expect(isEntryPoint(cliUrl, 'invalid\0path')).toBe(false);
    expect(isEntryPoint('data:text/javascript,export {}', join(root, 'dist', 'cli.js'))).toBe(
      false,
    );
  });

  it('rethrows unexpected filesystem errors with context instead of swallowing them', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'dist/cli.js': 'export {};\n',
    });
    const cliPath = join(root, 'dist', 'cli.js');
    const cliUrl = pathToFileURL(cliPath).href;

    const ioError = Object.assign(new Error('input/output error'), { code: 'EIO' });
    const failingRealpath = (): string => {
      throw ioError;
    };

    expect(() => isEntryPoint(cliUrl, cliPath, failingRealpath)).toThrowError(
      /Failed to resolve real path/,
    );

    const extensionlessCli = join(root, 'dist', 'cli');
    const failingCandidateRealpath = (candidate: string): string => {
      if (candidate === extensionlessCli) {
        throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
      }
      throw ioError;
    };

    expect(() =>
      isEntryPoint(cliUrl, extensionlessCli, failingCandidateRealpath),
    ).toThrowError(/Failed to resolve real path/);
  });

  it('returns false without throwing when realpath throws UNKNOWN (unreachable UNC) or EISDIR', () => {
    const moduleUrl = 'file:///D:/Proj/cli.js';
    const uncEntry = '\\\\unreachable-server\\share\\cli.js';

    const unknownProbed: string[] = [];
    const unknownRealpath = (candidate: string): string => {
      unknownProbed.push(candidate);
      if (candidate === uncEntry) {
        throw Object.assign(new Error(`UNKNOWN: unknown error, lstat '${candidate}'`), {
          code: 'UNKNOWN',
        });
      }
      return candidate;
    };
    expect(isEntryPoint(moduleUrl, uncEntry, unknownRealpath, () => true, 'win32')).toBe(false);
    expect(unknownProbed).toEqual([uncEntry]);

    const eisdirProbed: string[] = [];
    const eisdirRealpath = (candidate: string): string => {
      eisdirProbed.push(candidate);
      if (candidate === uncEntry) {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory '${candidate}'`), {
          code: 'EISDIR',
        });
      }
      return candidate;
    };
    expect(isEntryPoint(moduleUrl, uncEntry, eisdirRealpath, () => true, 'win32')).toBe(false);
    expect(eisdirProbed).toEqual([uncEntry]);
  });

  it('compares canonical paths case-insensitively on win32 and case-sensitively on linux', () => {
    const moduleUrl = 'file:///D:/Proj/cli.js';
    const moduleFilePath = fileURLToPath(moduleUrl);
    const canonicalModulePath = 'D:\\Proj\\cli.js';
    const differingCaseEntry = 'd:\\proj\\CLI.js';

    const stubRealpath = (candidate: string): string => {
      if (candidate === moduleFilePath || candidate === canonicalModulePath) {
        return canonicalModulePath;
      }
      if (candidate === differingCaseEntry) {
        return differingCaseEntry;
      }
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };
    const stubIsFile = (candidate: string): boolean =>
      candidate === differingCaseEntry || candidate === canonicalModulePath;

    expect(isEntryPoint(moduleUrl, differingCaseEntry, stubRealpath, stubIsFile, 'win32')).toBe(
      true,
    );
    expect(isEntryPoint(moduleUrl, differingCaseEntry, stubRealpath, stubIsFile, 'linux')).toBe(
      false,
    );
    expect(isEntryPoint(moduleUrl, canonicalModulePath, stubRealpath, stubIsFile, 'linux')).toBe(
      true,
    );
  });

  it('falls back to extension candidates when an extensionless entry resolves to a directory', () => {
    // Build paths from an absolute root so the test also works on Windows (needs a drive letter).
    const dirEntry = join(resolve(sep), 'workspace', 'cli');
    const fileEntry = `${dirEntry}.js`;
    const moduleUrl = pathToFileURL(fileEntry).href;
    const moduleFilePath = fileURLToPath(moduleUrl);

    const stubRealpath = (candidate: string): string => {
      if (candidate === dirEntry) {
        return dirEntry;
      }
      if (candidate === fileEntry || candidate === moduleFilePath) {
        return fileEntry;
      }
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };
    const stubIsFile = (candidate: string): boolean => candidate === fileEntry;

    expect(isEntryPoint(moduleUrl, dirEntry, stubRealpath, stubIsFile, 'linux')).toBe(true);
    expect(isEntryPoint(moduleUrl, `${dirEntry}${sep}`, stubRealpath, stubIsFile, 'linux')).toBe(
      false,
    );
  });

  it('resolves extensionless argv[1] to .ts when .js, .mjs, and .cjs candidates are missing', () => {
    // Build paths from an absolute root so the test also works on Windows (needs a drive letter).
    const extensionlessEntry = join(resolve(sep), 'workspace', 'src', 'cli');
    const tsPath = `${extensionlessEntry}.ts`;
    const moduleUrl = pathToFileURL(tsPath).href;
    const moduleFilePath = fileURLToPath(moduleUrl);
    const probed: string[] = [];

    const stubRealpath = (candidate: string): string => {
      probed.push(candidate);
      if (candidate === tsPath || candidate === moduleFilePath) {
        return tsPath;
      }
      throw Object.assign(new Error(`ENOENT: no such file ${candidate}`), { code: 'ENOENT' });
    };
    const stubIsFile = (candidate: string): boolean => candidate === tsPath;

    expect(isEntryPoint(moduleUrl, extensionlessEntry, stubRealpath, stubIsFile, 'linux')).toBe(
      true,
    );
    expect(probed).toEqual([
      extensionlessEntry,
      `${extensionlessEntry}.js`,
      `${extensionlessEntry}.mjs`,
      `${extensionlessEntry}.cjs`,
      tsPath,
      moduleFilePath,
    ]);
  });

  it('allows importing createCli from src/cli.ts without executing main()', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write');
    const stderrSpy = vi.spyOn(process.stderr, 'write');
    const exitCodeBefore = process.exitCode;
    try {
      const { createCli } = await import('../src/cli.js');
      await Promise.resolve();
      const program = createCli();
      expect(program.name()).toBe('crashbuddy');
      expect(stdoutSpy).not.toHaveBeenCalled();
      expect(stderrSpy).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(exitCodeBefore);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});
