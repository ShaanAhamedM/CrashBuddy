import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

describe('discoverNextJsProject', () => {
  it('discovers App Router routes under src/app, normalizes groups and slots, skips private folders, and extracts HTTP methods', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({
        name: 'app-router-fixture',
        dependencies: { next: '16.0.0', react: '19.0.0' },
      }),
      'next.config.ts': 'export default {};\n',
      'src/app/page.tsx': 'export default function Home() { return null; }\n',
      'src/app/(auth)/login/page.tsx': 'export default function Login() { return null; }\n',
      'src/app/_components/Widget.tsx': 'export function Widget() { return null; }\n',
      'src/app/_components/page.tsx': 'export default function HiddenPage() { return null; }\n',
      'src/app/@modal/items/[id]/page.tsx': 'export default function ItemModal() { return null; }\n',
      'src/app/docs/[[...slug]]/page.tsx': 'export default function Docs() { return null; }\n',
      'src/app/api/items/[id]/route.ts': [
        '// export async function PUT() { return new Response(); }',
        '/* export const PATCH = () => new Response(); */',
        'export async function GET() { return new Response(); }',
        'export const POST = async () => new Response();',
        'function delHandler() { return new Response(); }',
        'function getHelper() { return null; }',
        'export { delHandler as DELETE, getHelper as GET_HELPER };',
      ].join('\n'),
      'node_modules/some-pkg/app/ignored/page.tsx': 'export default function Ignored() { return null; }\n',
      '.next/server/app/page.js': 'module.exports = {};\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.isNextJs).toBe(true);
    expect(result.nextVersion).toBe('16.0.0');
    expect(result.routerType).toBe('app');
    expect(result.hasSrcDir).toBe(true);
    expect(result.nextConfigFile).toBe('next.config.ts');

    expect(result.pageRoutes).toEqual([
      {
        urlPath: '/',
        filePath: 'src/app/page.tsx',
        router: 'app',
        isDynamic: false,
      },
      {
        urlPath: '/docs/[[...slug]]',
        filePath: 'src/app/docs/[[...slug]]/page.tsx',
        router: 'app',
        isDynamic: true,
      },
      {
        urlPath: '/items/[id]',
        filePath: 'src/app/@modal/items/[id]/page.tsx',
        router: 'app',
        isDynamic: true,
      },
      {
        urlPath: '/login',
        filePath: 'src/app/(auth)/login/page.tsx',
        router: 'app',
        isDynamic: false,
      },
    ]);

    expect(result.apiRoutes).toEqual([
      {
        urlPath: '/api/items/[id]',
        filePath: 'src/app/api/items/[id]/route.ts',
        router: 'app',
        methods: ['GET', 'POST', 'DELETE'],
      },
    ]);
  });

  it('strips parallel route slot segments and deduplicates colliding routes like /', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({
        name: 'parallel-slots-fixture',
        dependencies: { next: '16.0.0' },
      }),
      'app/page.tsx': 'export default function Home() { return null; }\n',
      'app/@modal/page.tsx': 'export default function ModalRoot() { return null; }\n',
      'app/@sidebar/page.tsx': 'export default function SidebarRoot() { return null; }\n',
      'app/@sidebar/activity/page.tsx': 'export default function Activity() { return null; }\n',
      'app/dashboard/page.tsx': 'export default function Dashboard() { return null; }\n',
      'app/dashboard/@analytics/page.tsx': 'export default function AnalyticsSlot() { return null; }\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.pageRoutes).toEqual([
      {
        urlPath: '/',
        filePath: 'app/page.tsx',
        router: 'app',
        isDynamic: false,
      },
      {
        urlPath: '/activity',
        filePath: 'app/@sidebar/activity/page.tsx',
        router: 'app',
        isDynamic: false,
      },
      {
        urlPath: '/dashboard',
        filePath: 'app/dashboard/page.tsx',
        router: 'app',
        isDynamic: false,
      },
    ]);
  });

  it('discovers Pages Router pages and API routes while ignoring _app, _document, and _error', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({
        name: 'pages-router-fixture',
        dependencies: { next: '15.2.0' },
      }),
      'pages/index.tsx': 'export default function Index() { return null; }\n',
      'pages/_app.tsx': 'export default function App() { return null; }\n',
      'pages/_document.tsx': 'export default function Document() { return null; }\n',
      'pages/_error.tsx': 'export default function ErrorPage() { return null; }\n',
      'pages/posts/[slug].tsx': 'export default function Post() { return null; }\n',
      'pages/api/users.ts': 'export default function handler() {}\n',
      'pages/api/index.ts': 'export default function apiIndex() {}\n',
    });

    const result = await discoverNextJsProject(root);

    expect(result.isNextJs).toBe(true);
    expect(result.routerType).toBe('pages');
    expect(result.hasSrcDir).toBe(false);

    expect(result.pageRoutes).toEqual([
      {
        urlPath: '/',
        filePath: 'pages/index.tsx',
        router: 'pages',
        isDynamic: false,
      },
      {
        urlPath: '/posts/[slug]',
        filePath: 'pages/posts/[slug].tsx',
        router: 'pages',
        isDynamic: true,
      },
    ]);

    expect(result.apiRoutes).toEqual([
      {
        urlPath: '/api',
        filePath: 'pages/api/index.ts',
        router: 'pages',
        methods: [],
      },
      {
        urlPath: '/api/users',
        filePath: 'pages/api/users.ts',
        router: 'pages',
        methods: [],
      },
    ]);
  });

  it('detects hybrid routers, prefers Next.js 16 proxy.ts over middleware.ts, and detects src/middleware.ts fallback', async () => {
    const hybridRoot = await createTempDir();
    await writeFixtureFiles(hybridRoot, {
      'package.json': JSON.stringify({ dependencies: { next: '16.1.0' } }),
      'next.config.mjs': 'export default {};\n',
      'proxy.ts': 'export function proxy() {}\n',
      'middleware.ts': 'export function middleware() {}\n',
      'app/page.tsx': 'export default function AppHome() { return null; }\n',
      'pages/legacy.tsx': 'export default function Legacy() { return null; }\n',
      'pages/api/ping.ts': 'export default function ping() {}\n',
    });

    const hybridResult = await discoverNextJsProject(hybridRoot);
    expect(hybridResult.isNextJs).toBe(true);
    expect(hybridResult.routerType).toBe('hybrid');
    expect(hybridResult.nextConfigFile).toBe('next.config.mjs');
    expect(hybridResult.proxyFile).toBe('proxy.ts');
    expect(hybridResult.pageRoutes.map((r) => `${r.router}:${r.urlPath}`)).toEqual([
      'app:/',
      'pages:/legacy',
    ]);
    expect(hybridResult.apiRoutes.map((r) => `${r.router}:${r.urlPath}`)).toEqual([
      'pages:/api/ping',
    ]);

    const legacyRoot = await createTempDir();
    await writeFixtureFiles(legacyRoot, {
      'package.json': JSON.stringify({ dependencies: { next: '14.2.0' } }),
      'src/middleware.ts': 'export function middleware() {}\n',
      'src/app/page.tsx': 'export default function Home() { return null; }\n',
    });

    const legacyResult = await discoverNextJsProject(legacyRoot);
    expect(legacyResult.isNextJs).toBe(true);
    expect(legacyResult.hasSrcDir).toBe(true);
    expect(legacyResult.proxyFile).toBe('src/middleware.ts');
  });

  it('detects use server directives and parses only .env* variable keys without leaking values', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/actions/auth.ts': "'use server';\nexport async function signIn() {}\n",
      'src/components/Form.tsx': [
        'export function Form() {',
        '  async function submitAction() {',
        '    "use server";',
        '    return true;',
        '  }',
        '  return submitAction;',
        '}',
      ].join('\n'),
      'src/lib/commented.ts': "// 'use server';\nexport const notAnAction = true;\n",
      'node_modules/fake-pkg/action.ts': "'use server';\nexport async function bad() {}\n",
      '.env': [
        '# Database config',
        'DATABASE_URL=postgres://user:super-secret-password@db.internal:5432/app',
        'export AUTH_SECRET="top-secret-auth-token"',
        'PRIVATE_KEY="-----BEGIN PRIVATE KEY-----',
        'FAKE_INNER_KEY=should-not-parse-as-key',
        '-----END PRIVATE KEY-----"',
      ].join('\n'),
      '.env.local': [
        'STRIPE_SECRET_KEY=sk_test_never_leak_this_value',
        'NEXT_PUBLIC_SITE_URL=https://example.com # comment with =',
      ].join('\n'),
    });

    const result = await discoverNextJsProject(root);

    expect(result.serverActionFiles).toEqual([
      'src/actions/auth.ts',
      'src/components/Form.tsx',
    ]);

    expect(result.envFiles).toEqual([
      {
        filePath: '.env',
        keys: ['DATABASE_URL', 'AUTH_SECRET', 'PRIVATE_KEY'],
      },
      {
        filePath: '.env.local',
        keys: ['STRIPE_SECRET_KEY', 'NEXT_PUBLIC_SITE_URL'],
      },
    ]);

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('super-secret-password');
    expect(serialized).not.toContain('top-secret-auth-token');
    expect(serialized).not.toContain('sk_test_never_leak_this_value');
    expect(serialized).not.toContain('should-not-parse-as-key');
  });

  it('falls back gracefully with isNextJs: false for non-Next.js, empty, malformed, or missing directories', async () => {
    const emptyDir = await createTempDir();
    const emptyResult = await discoverNextJsProject(emptyDir);
    expect(emptyResult.isNextJs).toBe(false);
    expect(emptyResult.routerType).toBe('none');
    expect(emptyResult.pageRoutes).toEqual([]);
    expect(emptyResult.apiRoutes).toEqual([]);

    const nonNextDir = await createTempDir();
    await writeFixtureFiles(nonNextDir, {
      'package.json': JSON.stringify({
        name: 'plain-node-service',
        dependencies: { express: '^5.0.0' },
      }),
      'src/index.ts': 'console.log("hello");\n',
    });
    const nonNextResult = await discoverNextJsProject(nonNextDir);
    expect(nonNextResult.isNextJs).toBe(false);
    expect(nonNextResult.routerType).toBe('none');

    const brokenJsonDir = await createTempDir();
    await writeFixtureFiles(brokenJsonDir, {
      'package.json': '{ not valid json',
    });
    const brokenResult = await discoverNextJsProject(brokenJsonDir);
    expect(brokenResult.isNextJs).toBe(false);
    expect(brokenResult.routerType).toBe('none');

    const missingPath = join(emptyDir, 'does-not-exist');
    const missingResult = await discoverNextJsProject(missingPath);
    expect(missingResult.isNextJs).toBe(false);
    expect(missingResult.routerType).toBe('none');
  });
});
