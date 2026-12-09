import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { chmod, mkdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getFsErrorCode } from '../src/discovery/fs-utils.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

const UNSUPPORTED_CHMOD_ERROR_CODES = new Set([
  'EPERM',
  'ENOTSUP',
  'EROFS',
  'EOPNOTSUPP',
  'ENOSYS',
]);

const UNSUPPORTED_SYMLINK_ERROR_CODES = new Set([
  'EPERM',
  'EACCES',
  'ENOTSUP',
  'EOPNOTSUPP',
  'ENOSYS',
  'EROFS',
]);

function supportsChmodReadLock(): boolean {
  if (isRoot) {
    return false;
  }
  const probeDir = mkdtempSync(join(tmpdir(), 'crashbuddy-chmod-probe-'));
  const probeSubDir = join(probeDir, 'dir');
  const probeFile = join(probeDir, 'file');
  let subDirLocked = false;
  let fileLocked = false;
  try {
    try {
      try {
        mkdirSync(probeSubDir);
        writeFileSync(probeFile, 'probe', 'utf8');
        try {
          chmodSync(probeSubDir, 0o000);
          subDirLocked = true;
          chmodSync(probeFile, 0o000);
          fileLocked = true;
        } catch (error: unknown) {
          const code = getFsErrorCode(error);
          if (code !== undefined && UNSUPPORTED_CHMOD_ERROR_CODES.has(code)) {
            return false;
          }
          throw new Error(
            `Unexpected error locking probe paths with chmod: ${String(code ?? error)}`,
            { cause: error },
          );
        }

        let fileDenied = false;
        try {
          readFileSync(probeFile, 'utf8');
        } catch (error: unknown) {
          const code = getFsErrorCode(error);
          if (code === 'EACCES') {
            fileDenied = true;
          } else if (code !== 'EPERM') {
            throw new Error(
              `Unexpected error probing file chmod read lock: ${String(code ?? error)}`,
              { cause: error },
            );
          }
        }

        let dirDenied = false;
        try {
          readdirSync(probeSubDir);
        } catch (error: unknown) {
          const code = getFsErrorCode(error);
          if (code === 'EACCES') {
            dirDenied = true;
          } else if (code !== 'EPERM') {
            throw new Error(
              `Unexpected error probing directory chmod read lock: ${String(code ?? error)}`,
              { cause: error },
            );
          }
        }

        return fileDenied && dirDenied;
      } finally {
        if (fileLocked) {
          chmodSync(probeFile, 0o755);
        }
      }
    } finally {
      if (subDirLocked) {
        chmodSync(probeSubDir, 0o755);
      }
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

function supportsSymlinks(): boolean {
  const probeDir = mkdtempSync(join(tmpdir(), 'crashbuddy-symlink-probe-'));
  const targetDir = join(probeDir, 'target-dir');
  const targetFile = join(probeDir, 'target-file');
  try {
    mkdirSync(targetDir);
    writeFileSync(targetFile, 'probe', 'utf8');
    symlinkSync(targetDir, join(probeDir, 'dir-link'), 'dir');
    symlinkSync(targetFile, join(probeDir, 'file-link'), 'file');
    return true;
  } catch (error: unknown) {
    const code = getFsErrorCode(error);
    if (code !== undefined && UNSUPPORTED_SYMLINK_ERROR_CODES.has(code)) {
      return false;
    }
    throw new Error(`Unexpected error probing symlink support: ${String(code ?? error)}`, {
      cause: error,
    });
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
}

const canEnforceChmodReadLock = supportsChmodReadLock();
const canCreateSymlinks = supportsSymlinks();
const lockedPaths: string[] = [];

afterEach(async () => {
  const pathsToUnlock = lockedPaths.splice(0, lockedPaths.length).reverse();
  const unlockErrors: Error[] = [];
  try {
    for (const path of pathsToUnlock) {
      try {
        await chmod(path, 0o755);
      } catch (error: unknown) {
        unlockErrors.push(new Error(`Failed to unlock "${path}" after test`, { cause: error }));
      }
    }
  } finally {
    await cleanupTempDirs();
  }
  if (unlockErrors.length === 1 && unlockErrors[0] !== undefined) {
    throw unlockErrors[0];
  }
  if (unlockErrors.length > 1) {
    throw new AggregateError(
      unlockErrors,
      `Failed to unlock ${String(unlockErrors.length)} paths after test`,
    );
  }
});

const NEXT_PKG = JSON.stringify({ dependencies: { next: '16.0.0' } });

describe('discoverNextJsProject filesystem robustness', () => {
  // Requires POSIX chmod(0o000) to deny reads with EACCES (root and Windows NTFS do not enforce it).
  it.skipIf(!canEnforceChmodReadLock)('records unreadable directories and files as issues instead of crashing', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/page.tsx': 'export default function Home() { return null; }\n',
      'app/secret/page.tsx': 'export default function Secret() { return null; }\n',
      'app/api/locked/route.ts': 'export function GET() {}\n',
      '.env.local': 'TOKEN=value\n',
    });
    const lockedDir = join(root, 'app/secret');
    const lockedRoute = join(root, 'app/api/locked/route.ts');
    const lockedEnv = join(root, '.env.local');
    for (const path of [lockedDir, lockedRoute, lockedEnv]) {
      await chmod(path, 0o000);
      lockedPaths.push(path);
    }

    const result = await discoverNextJsProject(root);

    expect(result.isNextJs).toBe(true);
    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/']);
    expect(result.apiRoutes).toEqual([
      { urlPath: '/api/locked', filePath: 'app/api/locked/route.ts', router: 'app', methods: [] },
    ]);
    expect(result.envFiles).toEqual([]);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        { path: '.env.local', operation: 'read', code: 'EACCES' },
        { path: 'app/api/locked/route.ts', operation: 'read', code: 'EACCES' },
        { path: 'app/secret', operation: 'readdir', code: 'EACCES' },
      ]),
    );
  });

  // Requires OS permission to create file/dir symlinks (Windows without Developer Mode/admin throws EPERM).
  it.skipIf(!canCreateSymlinks)('follows symlinked route folders, files, and .env files', async () => {
    const root = await createTempDir();
    const shared = await createTempDir();
    await writeFixtureFiles(shared, {
      'dashboard/page.tsx': 'export default function Dash() { return null; }\n',
      'route.ts': 'export function POST() {}\n',
      'shared.env': 'SHARED_KEY=value\n',
    });
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/page.tsx': 'export default function Home() { return null; }\n',
    });
    await symlink(join(shared, 'dashboard'), join(root, 'app/dashboard'), 'dir');
    await mkdir(join(root, 'app/api/hook'), { recursive: true });
    await symlink(join(shared, 'route.ts'), join(root, 'app/api/hook/route.ts'), 'file');
    await symlink(join(shared, 'shared.env'), join(root, '.env'), 'file');

    const result = await discoverNextJsProject(root);

    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/', '/dashboard']);
    expect(result.apiRoutes).toEqual([
      { urlPath: '/api/hook', filePath: 'app/api/hook/route.ts', router: 'app', methods: ['POST'] },
    ]);
    expect(result.envFiles).toEqual([{ filePath: '.env', keys: ['SHARED_KEY'] }]);
  });

  // Requires OS permission to create symlinks (Windows without Developer Mode/admin throws EPERM).
  it.skipIf(!canCreateSymlinks)('breaks symlink cycles and reports dangling symlinks', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/loop/page.tsx': 'export default function Loop() { return null; }\n',
    });
    await symlink(join(root, 'app'), join(root, 'app/loop/back'), 'dir');
    await symlink(join(root, 'missing-target'), join(root, 'app/dangling'), 'dir');

    const result = await discoverNextJsProject(root);

    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/loop']);
    expect(result.issues).toEqual(
      expect.arrayContaining([
        { path: 'app/dangling', operation: 'stat', code: 'ENOENT' },
        { path: 'app/loop/back', operation: 'symlink-cycle', code: 'ELOOP' },
      ]),
    );
  });

  it('keeps routes named like build folders and only skips build folders at the root', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/coverage/page.tsx': 'export default function Coverage() { return null; }\n',
      'app/dist/route.ts': 'export function GET() {}\n',
      'src/features/build/actions.ts': "'use server';\nexport async function a() {}\n",
      'dist/server/actions.js': "'use server';\nexports.a = 1;\n",
      'public/vendor.js': "'use server';\n",
      'packages/ui/node_modules/x/a.ts': "'use server';\n",
      'src/actions.mts': "'use server';\nexport async function b() {}\n",
    });

    const result = await discoverNextJsProject(root);

    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/coverage']);
    expect(result.apiRoutes.map((r) => r.urlPath)).toEqual(['/dist']);
    expect(result.serverActionFiles).toEqual(['src/actions.mts', 'src/features/build/actions.ts']);
  });

  it('detects route.tsx handlers and skips intercepting routes during a full scan', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/photo/[id]/page.tsx': 'export default function Photo() { return null; }\n',
      'app/@modal/(.)photo/[id]/page.tsx': 'export default function PhotoModal() { return null; }\n',
      'app/api/og/route.tsx': 'export async function GET() { return new Response(); }\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.pageRoutes.map((r) => r.filePath)).toEqual(['app/photo/[id]/page.tsx']);
    expect(result.apiRoutes).toEqual([
      { urlPath: '/api/og', filePath: 'app/api/og/route.tsx', router: 'app', methods: ['GET'] },
    ]);
  });

  it('detects Next.js from next.config.* even when package.json is missing or malformed', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': '{ broken',
      'next.config.js': 'module.exports = {};\n',
      'pages/index.tsx': 'export default function Index() { return null; }\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.isNextJs).toBe(true);
    expect(result.nextVersion).toBeUndefined();
    expect(result.nextConfigFile).toBe('next.config.js');
    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/']);
  });

  it('ignores .envrc and other non-dotenv files', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      '.envrc': 'export DIRENV_SECRET=1\n',
      '.env.production': 'PROD_KEY=1\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.envFiles).toEqual([{ filePath: '.env.production', keys: ['PROD_KEY'] }]);
  });

  it('sorts routes with locale-independent ordinal ordering', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': NEXT_PKG,
      'app/alpha/page.tsx': 'export default function Alpha() { return null; }\n',
      'app/Zeta/page.tsx': 'export default function Zeta() { return null; }\n',
      'app/beta/page.tsx': 'export default function Beta() { return null; }\n',
    });

    const result = await discoverNextJsProject(root);
    // localeCompare would give /alpha, /beta, /Zeta; ordinal order is machine-independent.
    expect(result.pageRoutes.map((r) => r.urlPath)).toEqual(['/Zeta', '/alpha', '/beta']);
  });
});
