import { afterEach, describe, expect, it } from 'vitest';
import { leakedClientSecretsCheck } from '../src/checks/static/leaked-client-secrets.js';
import { unprotectedServerActionsCheck } from '../src/checks/static/unprotected-server-actions.js';
import { formatAuditReport, shouldFailCiGate } from '../src/core/format-report.js';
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
  it('passes when NEXT_PUBLIC_ keys are safe and secret keys stay server-only', async () => {
    const discovery = {
      ...createEmptyDiscovery('/tmp/safe-app'),
      isNextJs: true,
      envFiles: [
        {
          filePath: '.env.local',
          keys: ['NEXT_PUBLIC_APP_URL', 'NEXT_PUBLIC_POSTHOG_HOST', 'STRIPE_SECRET_KEY', 'DATABASE_URL'],
        },
      ],
    };

    const result = await leakedClientSecretsCheck.run(buildContext('/tmp/safe-app', { discovery }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('fails with critical severity when NEXT_PUBLIC_ keys expose secret-like names', async () => {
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
  });
});

describe('unprotectedServerActionsCheck', () => {
  it('passes when Server Actions check session via direct calls, supabase.auth, or local helpers', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/actions.ts': [
        "'use server';",
        'async function requireAdminSession(): Promise<{ userId: string }> {',
        '  const session = await getServerSession();',
        '  if (!session) throw new Error("Unauthorized");',
        '  return session;',
        '}',
        'export async function updateSettings(): Promise<{ ok: boolean }> {',
        '  await requireAdminSession();',
        '  return { ok: true };',
        '}',
        'export const deletePost = async (id: string): Promise<void> => {',
        '  const { data } = await supabase.auth.getUser();',
        '  if (!data) throw new Error("Unauthorized");',
        '};',
      ].join('\n'),
    });

    const discovery = await discoverNextJsProject(root);
    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('fails with high severity for module-level and inline Server Actions missing auth checks', async () => {
    const root = await createTempDir();
    await writeFixtureFiles(root, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      'src/app/actions.ts': [
        "'use server';",
        '// auth() in a comment must not count as a real check',
        'export async function promoteUser(userId: string): Promise<string> {',
        '  return userId;',
        '}',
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
        '  return inlineMutate;',
        '}',
      ].join('\n'),
    });

    const discovery = await discoverNextJsProject(root);
    const result = await unprotectedServerActionsCheck.run(buildContext(root, { discovery }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.evidence).toContain('src/app/actions.ts: promoteUser()');
    expect(result.evidence).toContain('src/components/InlineForm.tsx: inlineMutate()');
    expect(result.evidence).not.toContain('safeAction');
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
});
