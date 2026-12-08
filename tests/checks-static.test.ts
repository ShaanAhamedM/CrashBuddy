import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildBypassHeaderList,
  extractProxyHeaderCandidates,
  extractProxyMatcherPaths,
} from '../src/checks/runtime/proxy-header-parser.js';
import {
  PUBLIC_CLIENT_KEY_ALLOWLIST_FRAGMENTS,
  leakedClientSecretsCheck,
} from '../src/checks/static/leaked-client-secrets.js';
import { unprotectedServerActionsCheck } from '../src/checks/static/unprotected-server-actions.js';
import { formatAuditReport, shouldFailCiGate } from '../src/core/format-report.js';
import { MAX_SOURCE_FILE_BYTES, walkFiles } from '../src/discovery/fs-utils.js';
import { discoverNextJsProject } from '../src/discovery/nextjs.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

function buildContext(rootDir: string, overrides: Partial<CheckContext> = {}): CheckContext {
  return {
    targetPath: rootDir,
    discoveredRoutes: [],
    discovery: createEmptyDiscovery(rootDir),
    ...overrides,
  };
}

describe('leakedClientSecretsCheck', () => {
  it('passes for safe NEXT_PUBLIC_ config keys including non-secret policy suffixes and server-only secrets', async () => {
    const discovery = {
      ...createEmptyDiscovery('/tmp/safe-app'),
      isNextJs: true,
      envFiles: [
        {
          filePath: '.env.local',
          keys: [
            'NEXT_PUBLIC_APP_URL',
            'NEXT_PUBLIC_POSTHOG_HOST',
            'NEXT_PUBLIC_SUPABASE_ANON_KEY',
            'NEXT_PUBLIC_FIREBASE_API_KEY',
            'NEXT_PUBLIC_PASSWORD_MIN_LENGTH',
            'NEXT_PUBLIC_TOKEN_TTL',
            'STRIPE_SECRET_KEY',
            'DATABASE_URL',
          ],
        },
      ],
    };

    const result = await leakedClientSecretsCheck.run(buildContext('/tmp/safe-app', { discovery }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('fails with critical severity when NEXT_PUBLIC_ keys expose secret-like names or DB URLs', async () => {
    const discovery = {
      ...createEmptyDiscovery('/tmp/leaky-app'),
      isNextJs: true,
      envFiles: [
        {
          filePath: '.env.local',
          keys: [
            'NEXT_PUBLIC_APP_URL',
            'NEXT_PUBLIC_STRIPE_SECRET_KEY',
            'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY',
            'NEXT_PUBLIC_POSTGRES_URL',
            'NEXT_PUBLIC_SIGNING_KEY',
          ],
        },
      ],
    };

    const result = await leakedClientSecretsCheck.run(buildContext('/tmp/leaky-app', { discovery }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.affectedTarget).toBe('.env.local');
    expect(result.evidence).toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
    expect(result.evidence).toContain('NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY');
    expect(result.evidence).toContain('NEXT_PUBLIC_POSTGRES_URL');
    expect(result.evidence).toContain('NEXT_PUBLIC_SIGNING_KEY');
  });

  it('allows public-by-design NEXT_PUBLIC_*_TOKEN/KEY allowlist fragments without flagging', async () => {
    expect(PUBLIC_CLIENT_KEY_ALLOWLIST_FRAGMENTS).toEqual([
      'PUBLISHABLE',
      'ANON',
      'PUBLIC_KEY',
      'ANALYTICS',
      'MAPBOX',
      'POSTHOG',
      'SENTRY_DSN',
      'GOOGLE_MAPS',
      'RECAPTCHA_SITE',
      'FIREBASE_API_KEY',
      'SUPABASE_ANON',
      'CLERK_PUBLISHABLE',
      'STRIPE_PUBLISHABLE',
      'GTM',
      'GA_',
    ]);

    const allowlistedKeys = [
      'NEXT_PUBLIC_APP_PUBLISHABLE_TOKEN',
      'NEXT_PUBLIC_ANON_TOKEN',
      'NEXT_PUBLIC_VAPID_PUBLIC_KEY',
      'NEXT_PUBLIC_ANALYTICS_TOKEN',
      'NEXT_PUBLIC_MAPBOX_ACCESS_KEY',
      'NEXT_PUBLIC_MAPBOX_TOKEN',
      'NEXT_PUBLIC_POSTHOG_TOKEN',
      'NEXT_PUBLIC_SENTRY_DSN_TOKEN',
      'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY',
      'NEXT_PUBLIC_RECAPTCHA_SITE_TOKEN',
      'NEXT_PUBLIC_FIREBASE_API_KEY',
      'NEXT_PUBLIC_SUPABASE_ANON_TOKEN',
      'NEXT_PUBLIC_CLERK_PUBLISHABLE_TOKEN',
      'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY',
      'NEXT_PUBLIC_GTM_TOKEN',
      'NEXT_PUBLIC_GA_TOKEN',
    ];

    const discovery = {
      ...createEmptyDiscovery('/tmp/public-allowlist-app'),
      isNextJs: true,
      envFiles: [{ filePath: '.env.production', keys: allowlistedKeys }],
    };

    const result = await leakedClientSecretsCheck.run(
      buildContext('/tmp/public-allowlist-app', { discovery }),
    );
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('flags vendor secret NEXT_PUBLIC_ keys even when named with API_KEY', async () => {
    const vendorSecretKeys = [
      'NEXT_PUBLIC_OPENAI_API_KEY',
      'NEXT_PUBLIC_ANTHROPIC_API_KEY',
      'NEXT_PUBLIC_STRIPE_SECRET_KEY',
      'NEXT_PUBLIC_AWS_SECRET_ACCESS_KEY',
      'NEXT_PUBLIC_TWILIO_API_KEY',
      'NEXT_PUBLIC_SENDGRID_API_KEY',
      'NEXT_PUBLIC_RESEND_API_KEY',
      'NEXT_PUBLIC_DATABASE_URL',
      'NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY',
      'NEXT_PUBLIC_JWT_PRIVATE_KEY',
    ];

    for (const secretKey of vendorSecretKeys) {
      const discovery = {
        ...createEmptyDiscovery('/tmp/vendor-secret-app'),
        isNextJs: true,
        envFiles: [{ filePath: '.env.local', keys: [secretKey] }],
      };

      const result = await leakedClientSecretsCheck.run(
        buildContext('/tmp/vendor-secret-app', { discovery }),
      );
      expect(result.passed, `Expected ${secretKey} to fail`).toBe(false);
      expect(result.severity).toBe('critical');
      expect(result.evidence).toContain(secretKey);
    }
  });
});

describe('unprotectedServerActionsCheck', () => {
  it('passes when Server Actions check session via direct calls, generics, optional chaining, supabase.auth, or sync/async helpers', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/actions.ts': [
        "'use server';",
        'async function requireAdminSession(): Promise<{ userId: string }> {',
        '  const session = await getServerSession<{ userId: string }>();',
        '  if (!session) throw new Error("Unauthorized");',
        '  return session;',
        '}',
        'const assertSyncCookie = () => {',
        '  const store = cookies().get("session");',
        '  if (!store) throw new Error("Unauthorized");',
        '};',
        'export async function updateSettings(): Promise<{ ok: boolean }> {',
        '  await requireAdminSession();',
        '  return { ok: true };',
        '}',
        'export const deletePost = async (id: string): Promise<void> => {',
        '  const { data } = await supabase.auth?.getUser();',
        '  if (!data) throw new Error("Unauthorized");',
        '};',
        'export async function syncChecked(): Promise<boolean> {',
        '  assertSyncCookie();',
        '  return true;',
        '}',
        'export async function optionalChained(): Promise<void> {',
        '  await auth?.();',
        '}',
      ].join('\n'),
    });

    const discovery = await discoverNextJsProject(root);
    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('catches unprotected actions even with comments, strings, passive .auth access, uncalled nested helpers, concise arrows, complex types, and default exports', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/actions.ts': [
        "'use server';",
        '// auth() in a comment must not count as a real check',
        'export async function promoteUser(userId: string): Promise<string> {',
        '  const note = "auth() getServerSession()";',
        '  const passive = config.auth;',
        '  function unusedNested() { return auth(); }',
        '  return userId + note + String(passive);',
        '}',
        'export const concisePromote = async (id: string) => db.promote(id);',
        'export const typedAction: (input: { id: string; role: string }) => Promise<void> = async (input) => {',
        '  await db.save(input);',
        '};',
        'async function reExportedDefault(id: string) {',
        '  return db.remove(id);',
        '}',
        'export default reExportedDefault;',
        'export async function safeAction(): Promise<string> {',
        '  const session = await auth();',
        '  return String(session);',
        '}',
      ].join('\n'),
      'src/components/InlineForm.tsx': [
        'export function InlineForm() {',
        '  async function inlineMutate() {',
        '    "use server";',
        '    return true;',
        '  }',
        '  async function notADirective() {',
        '    "use server"',
        '      .toUpperCase();',
        '  }',
        '  return [inlineMutate, notADirective];',
        '}',
      ].join('\n'),
    });

    const discovery = await discoverNextJsProject(root);
    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('src/app/actions.ts: promoteUser()');
    expect(result.evidence).toContain('src/app/actions.ts: concisePromote()');
    expect(result.evidence).toContain('src/app/actions.ts: typedAction()');
    expect(result.evidence).toContain('src/app/actions.ts: reExportedDefault()');
    expect(result.evidence).toContain('src/components/InlineForm.tsx: inlineMutate()');
    expect(result.evidence).not.toContain('safeAction');
    expect(result.evidence).not.toContain('notADirective');
  });

  it('requires cookies()/headers() reads to use session/token/auth-like names and recognizes auth wrapper callees', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/cookie-header-actions.ts': [
        "'use server';",
        'export async function bareCookiesOnly() {',
        '  const store = await cookies();',
        '  return Boolean(store);',
        '}',
        'export async function nonAuthCookieTheme() {',
        '  const theme = (await cookies()).get("theme");',
        '  return theme?.value ?? "light";',
        '}',
        'export async function nonAuthUserAgentHeader() {',
        '  const hdrs = await headers();',
        '  return hdrs.get("user-agent");',
        '}',
        'export async function sessionCookieDirect() {',
        '  const sess = cookies().get("session");',
        '  if (!sess) throw new Error("Unauthorized");',
        '  return true;',
        '}',
        'export async function sessionCookieViaStoreVar() {',
        '  const store = await cookies();',
        '  const tok = store.get("auth_token");',
        '  if (!tok) throw new Error("Unauthorized");',
        '  return true;',
        '}',
        'export async function authorizationHeaderDirect() {',
        '  const bearer = headers().get("authorization");',
        '  if (!bearer) throw new Error("Unauthorized");',
        '  return true;',
        '}',
      ].join('\n'),
      'src/app/wrapped-actions.ts': [
        "'use server';",
        'export const wrappedWithAuth = withAuth(async (id: string) => {',
        '  return db.update(id);',
        '});',
        'export const wrappedAuthedAction = authedAction.schema(z.object({})).action(async () => {',
        '  return db.save();',
        '});',
        'export const wrappedRequireAuth = requireAuth(async () => {',
        '  return db.remove();',
        '});',
        'export const wrappedRoleGuard = requireRole("admin")(async () => {',
        '  return db.purge();',
        '});',
        'export const wrappedPermission = checkPermission("posts:write", async () => {',
        '  return db.publish();',
        '});',
        'export const wrappedSessionGuard = sessionGuard(async () => {',
        '  return db.touch();',
        '});',
        'export const wrappedSecure = secureMutation(async function inner() {',
        '  "use server";',
        '  return db.audit();',
        '});',
        'export const negatedWithoutAuth = withoutAuth(async () => {',
        '  return db.openWrite();',
        '});',
        'export const negatedUnauthenticated = unauthenticatedAction(async () => {',
        '  return db.anonWrite();',
        '});',
        'export const unwrappedLogger = withLogging(async () => {',
        '  return db.unprotectedWrite();',
        '});',
        'export default protectAction(async () => {',
        '  return db.defaultOp();',
        '});',
      ].join('\n'),
    });

    const discovery = await discoverNextJsProject(root);
    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');

    // Bare or non-auth cookies()/headers() and non-auth wrappers must be flagged:
    expect(result.evidence).toContain('bareCookiesOnly()');
    expect(result.evidence).toContain('nonAuthCookieTheme()');
    expect(result.evidence).toContain('nonAuthUserAgentHeader()');
    expect(result.evidence).toContain('unwrappedLogger()');
    expect(result.evidence).toContain('negatedWithoutAuth()');
    expect(result.evidence).toContain('negatedUnauthenticated()');

    // Auth-keyed cookies()/headers() and auth-named wrapper callees must count as protected:
    expect(result.evidence).not.toContain('sessionCookieDirect');
    expect(result.evidence).not.toContain('sessionCookieViaStoreVar');
    expect(result.evidence).not.toContain('authorizationHeaderDirect');
    expect(result.evidence).not.toContain('wrappedWithAuth');
    expect(result.evidence).not.toContain('wrappedAuthedAction');
    expect(result.evidence).not.toContain('wrappedRequireAuth');
    expect(result.evidence).not.toContain('wrappedRoleGuard');
    expect(result.evidence).not.toContain('wrappedPermission');
    expect(result.evidence).not.toContain('wrappedSessionGuard');
    expect(result.evidence).not.toContain('wrappedSecure');
    expect(result.evidence).not.toContain('inner');
    expect(result.evidence).not.toContain('default()');
  });

  it('handles unreadable or vanished Server Action files gracefully without crashing the check', async () => {
    const root = await createTempDir();
    const discovery = {
      ...createEmptyDiscovery(root),
      isNextJs: true,
      serverActionFiles: ['src/app/deleted-actions.ts'],
    };

    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('src/app/deleted-actions.ts');
  });

  it('skips files larger than 1 MB across walkFiles, discovery, and static checks without crashing, and says so', async () => {
    const root = await createTempDir();
    const actionHeader = "'use server';\nexport async function unsafeGiantAction() { return 1; }\n";
    const oversizedAction = `${actionHeader}${'//'.padEnd(MAX_SOURCE_FILE_BYTES - actionHeader.length + 1, 'x')}`;
    const exactLimitPrefix = "'use server';\nexport async function safeAtLimit() { await auth(); }\n";
    const exactLimitAction = `${exactLimitPrefix}${'//'.padEnd(MAX_SOURCE_FILE_BYTES - exactLimitPrefix.length, 'y')}`;
    const envHeader = 'NEXT_PUBLIC_STRIPE_SECRET_KEY=sk_live_giant\n';
    const oversizedEnv = `${envHeader}#${'z'.repeat(MAX_SOURCE_FILE_BYTES - envHeader.length)}`;

    expect(Buffer.byteLength(oversizedAction, 'utf8')).toBe(MAX_SOURCE_FILE_BYTES + 1);
    expect(Buffer.byteLength(exactLimitAction, 'utf8')).toBe(MAX_SOURCE_FILE_BYTES);
    expect(Buffer.byteLength(oversizedEnv, 'utf8')).toBe(MAX_SOURCE_FILE_BYTES + 1);

    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/giant-actions.ts': oversizedAction,
      'src/app/at-limit-actions.ts': exactLimitAction,
      '.env.local': oversizedEnv,
      '.env': 'NEXT_PUBLIC_APP_URL=https://example.com\n',
    });

    const walkIssues: { path: string; operation: 'stat' | 'readdir' | 'read' | 'realpath' | 'symlink-cycle'; code: string }[] = [];
    const walked = await walkFiles(join(root, 'src'), walkIssues);
    expect(walked.some((filePath) => filePath.endsWith('giant-actions.ts'))).toBe(false);
    expect(walked.some((filePath) => filePath.endsWith('at-limit-actions.ts'))).toBe(true);
    expect(walkIssues).toEqual([]);

    const discovery = await discoverNextJsProject(root);
    expect(discovery.issues).toEqual([]);
    expect(discovery.serverActionFiles).toEqual(['src/app/at-limit-actions.ts']);
    expect(discovery.envFiles).toEqual([{ filePath: '.env', keys: ['NEXT_PUBLIC_APP_URL'] }]);

    const actionsResult = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(actionsResult.passed).toBe(true);
    expect(JSON.stringify(actionsResult)).not.toContain('giant-actions.ts');

    // Also verify direct invocation of static checks when oversized paths are passed explicitly.
    const directActionsResult = await unprotectedServerActionsCheck.run(
      buildContext(root, {
        discovery: {
          ...discovery,
          serverActionFiles: ['src/app/giant-actions.ts'],
        },
      }),
    );
    expect(directActionsResult.passed).toBe(true);
    expect(directActionsResult.summary).toContain('could be scanned');
    expect(directActionsResult.evidence).toContain('NOT scanned (over 1 MB): src/app/giant-actions.ts');

    const directSecretsResult = await leakedClientSecretsCheck.run(
      buildContext(root, {
        discovery: {
          ...discovery,
          envFiles: [
            { filePath: '.env.local', keys: ['NEXT_PUBLIC_STRIPE_SECRET_KEY'] },
            { filePath: '.env', keys: ['NEXT_PUBLIC_APP_URL'] },
          ],
        },
      }),
    );
    expect(directSecretsResult.passed).toBe(true);
    expect(JSON.stringify(directSecretsResult)).not.toContain('NEXT_PUBLIC_STRIPE_SECRET_KEY');
    expect(directSecretsResult.evidence).toContain('1 file(s) over 1 MB were NOT scanned');
  });
});

describe('proxy-header-parser', () => {
  it('extracts custom headers and compared values while ignoring comments, strings, and standard transport headers', () => {
    const proxySource = [
      'import { NextRequest, NextResponse } from "next/server";',
      '// request.headers.get("x-commented-out") === "yes"',
      'const doc = "request.headers.get(\'x-in-string\')";',
      'export function middleware(request: NextRequest) {',
      '  const host = request.headers.get("host");',
      '  const hdrs = request.headers;',
      '  if (request.headers.get("x-corp-debug")?.toLowerCase() === "enable") return NextResponse.next();',
      '  if ("secret-val" === hdrs.get("x-yoda-bypass")) return NextResponse.next();',
      '  if (request.headers["x-bracket-gate"]) return NextResponse.next();',
      '  return NextResponse.json({ host }, { status: 401 });',
      '}',
      'export const config = { matcher: ["/secret/:path*", "/internal"] };',
    ].join('\n');

    const extracted = extractProxyHeaderCandidates(proxySource);
    expect(extracted).toEqual([
      { name: 'x-corp-debug', value: 'enable', source: 'static' },
      { name: 'x-yoda-bypass', value: 'secret-val', source: 'static' },
      { name: 'x-bracket-gate', value: 'true', source: 'static' },
      { name: 'x-bracket-gate', value: '1', source: 'static' },
    ]);

    expect(extractProxyMatcherPaths(proxySource)).toEqual(['/secret', '/internal']);

    const combined = buildBypassHeaderList(proxySource);
    const names = combined.map((c) => c.name);
    expect(names).toContain('x-corp-debug');
    expect(names).toContain('x-middleware-subrequest');
    expect(names).toContain('x-forwarded-for');
    expect(names).toContain('x-original-url');
    expect(names).toContain('x-rewrite-url');
    // Must never hardcode victim-app's x-internal-bypass when not in proxySource.
    expect(names).not.toContain('x-internal-bypass');
  });
});

describe('formatAuditReport and shouldFailCiGate', () => {
  it('groups PASS, SKIP, and FAIL results cleanly and sanitizes control sequences', () => {
    const results: CheckResult[] = [
      {
        id: 'config/workspace-sanity',
        passed: true,
        severity: 'info',
        summary: 'Healthy',
        evidence: 'OK',
        durationMs: 1,
      },
      {
        id: 'auth/open-admin-routes',
        passed: false,
        severity: 'critical',
        summary: 'Admin route exposed\u001b[31m',
        evidence: 'GET /admin -> 200',
        affectedTarget: '/admin',
        fixHint: 'Require auth',
        durationMs: 4,
      },
      {
        id: 'chaos/malformed-json-stack-leak',
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped runtime check',
        evidence: '--no-server',
        durationMs: 0,
      },
    ];

    const report = formatAuditReport(results);
    expect(report).toContain('FAIL (1):');
    expect(report).toContain('SKIP (1):');
    expect(report).toContain('PASS (1):');
    expect(report).toContain('Launch Gate: FAIL');
    expect(report).not.toContain('\u001b');
    expect(shouldFailCiGate(results)).toBe(true);
  });

  it('passes CI launch gate when only medium or lower severity checks fail', () => {
    const mediumOnly: CheckResult[] = [
      {
        id: 'config/cors-and-headers',
        passed: false,
        severity: 'medium',
        summary: 'Missing security headers',
        evidence: 'X-Powered-By exposed',
        durationMs: 2,
      },
    ];

    expect(shouldFailCiGate(mediumOnly)).toBe(false);
    expect(formatAuditReport(mediumOnly)).toContain('Launch Gate: PASS');
  });

  function mediumFailures(count: number): CheckResult[] {
    return Array.from({ length: count }, (_, index) => ({
      id: `config/medium-${String(index)}`,
      passed: false,
      severity: 'medium' as const,
      summary: 'Medium problem',
      evidence: 'example',
      durationMs: 1,
    }));
  }

  it('keeps the launch gate passing at 6 medium failures (score 64, RISKY)', () => {
    const results = mediumFailures(6);
    const report = formatAuditReport(results);

    expect(shouldFailCiGate(results)).toBe(false);
    expect(report).toContain('Survival Score: 64/100  [RISKY]');
    expect(report).toContain('Launch Gate: PASS');
  });

  it('fails the launch gate when many medium failures push the verdict to DO NOT SHIP', () => {
    const results = mediumFailures(7);
    const report = formatAuditReport(results);

    expect(shouldFailCiGate(results)).toBe(true);
    expect(report).toContain('Survival Score: 58/100  [DO NOT SHIP]');
    expect(report).toContain('Launch Gate: FAIL (Survival Score is below 60)');
  });

  it('explains a critical or high failure as the gate reason even when the verdict is DO NOT SHIP', () => {
    const results: CheckResult[] = [
      ...mediumFailures(7),
      {
        id: 'auth/open-admin-routes',
        passed: false,
        severity: 'high',
        summary: 'Admin route exposed',
        evidence: 'GET /admin -> 200',
        durationMs: 1,
      },
    ];

    expect(shouldFailCiGate(results)).toBe(true);
    expect(formatAuditReport(results)).toContain('Launch Gate: FAIL (critical/high checks failed)');
  });
});
