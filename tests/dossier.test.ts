import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { formatCheckCatalog, getRegisteredCheckCatalog } from '../src/checks/catalog.js';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import {
  parseOnlyCheckIds,
  runAudit,
  scrubCheckResult,
  selectCheckPlugins,
  type AuditRunResult,
} from '../src/core/audit-runner.js';
import {
  formatFixDossier,
  formatJsonAuditReport,
  formatTargetedRerunCommand,
  writeFixDossier,
} from '../src/core/format-dossier.js';
import type { AuthConfig } from '../src/types/auth.js';
import type { CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir } from './helpers/fixtures.js';

const VICTIM_APP_DIR = resolve(import.meta.dirname, '..', 'test-fixtures', 'victim-app');

afterEach(async () => {
  await cleanupTempDirs();
});

describe('Step 6 audit filtering and check catalog', () => {
  it('parses comma-separated and repeated --only check IDs and validates unknown IDs cleanly', () => {
    const parsed = parseOnlyCheckIds([
      'auth/idor-cross-account, chaos/malformed-json-stack-leak',
      'config/leaked-client-secrets',
      'auth/idor-cross-account',
    ]);
    expect(parsed).toEqual([
      'auth/idor-cross-account',
      'chaos/malformed-json-stack-leak',
      'config/leaked-client-secrets',
    ]);

    expect(() => parseOnlyCheckIds(['', '  ,  '])).toThrow(/--only requires at least one/);

    const selected = selectCheckPlugins(DEFAULT_CHECK_PLUGINS, [
      'chaos/malformed-json-stack-leak',
      'config/leaked-client-secrets',
    ]);
    expect(selected.map((p) => p.id)).toEqual([
      'config/leaked-client-secrets',
      'chaos/malformed-json-stack-leak',
    ]);

    expect(() =>
      selectCheckPlugins(DEFAULT_CHECK_PLUGINS, ['auth/does-not-exist']),
    ).toThrow(/Unknown check ID\(s\): auth\/does-not-exist.*crashtest list/);
  });

  it('lists all registered checks with categories and descriptions', () => {
    const catalog = getRegisteredCheckCatalog();
    expect(catalog).toHaveLength(DEFAULT_CHECK_PLUGINS.length);
    for (const entry of catalog) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(entry.description.trim().length).toBeGreaterThan(10);
    }

    const formatted = formatCheckCatalog(catalog);
    expect(formatted).toContain(`Registered CrashTest Checks (${String(DEFAULT_CHECK_PLUGINS.length)}):`);
    expect(formatted).toContain('config/leaked-client-secrets');
    expect(formatted).toContain('auth/idor-cross-account');
    expect(formatted).toContain('browser/page-health-and-hydration');
  });

  it('runs a targeted single-check audit silently without emitting banners when onLog is omitted', async () => {
    const audit = await runAudit({
      targetDir: VICTIM_APP_DIR,
      onlyChecks: ['config/leaked-client-secrets'],
      server: false,
      browser: false,
    });

    expect(audit.results).toHaveLength(1);
    expect(audit.results[0]?.id).toBe('config/leaked-client-secrets');
    expect(audit.results[0]?.passed).toBe(false);
    expect(audit.results[0]?.severity).toBe('critical');
    expect(audit.launchGatePassed).toBe(false);
    expect(JSON.stringify(audit)).not.toContain('sk_live_FAKE_CRASHTEST_KEY_12345');
  });
});

describe('Step 6 JSON report and Markdown Fix Dossier formatting', () => {
  function buildSampleAudit(): { readonly audit: AuditRunResult; readonly auth: AuthConfig } {
    const auth: AuthConfig = {
      userA: {
        headers: {
          Authorization: 'Bearer super_secret_token_A_999',
          'x-user-id': 'acct-secret-1',
        },
      },
      userB: {
        headers: {
          Authorization: 'Bearer super_secret_token_B_888',
        },
      },
    };

    const rawResults: CheckResult[] = [
      {
        id: 'config/low-note',
        passed: false,
        severity: 'low',
        summary: 'Minor config notice',
        evidence: 'Consider enabling X-DNS-Prefetch-Control.',
        affectedTarget: 'next.config.ts',
        fixHint: 'Set header in next.config.ts.',
        durationMs: 2,
      },
      {
        id: 'auth/idor-cross-account',
        passed: false,
        severity: 'critical',
        summary: 'IDOR leak for token super_secret_token_A_999',
        evidence:
          'Route /api/orders/123?token=query_secret_555 leaked payload\nHeader: super_secret_token_B_888',
        affectedTarget: '/api/orders/123?token=query_secret_555',
        fixHint: 'Enforce session ownership check.',
        durationMs: 12,
      },
      {
        id: 'auth/private-cache-headers',
        passed: false,
        severity: 'medium',
        summary: 'Missing Cache-Control directive',
        evidence: '```inline code``` missing private, no-store',
        affectedTarget: '/api/orders/123',
        fixHint: 'Set Cache-Control: private, no-store.',
        durationMs: 4,
      },
      {
        id: 'chaos/malformed-json-stack-leak',
        passed: false,
        severity: 'high',
        summary: 'Unhandled 500 with key sk_live_FAKE_DOSSIER_LEAK_777',
        evidence: 'Error: leaked sk_live_FAKE_DOSSIER_LEAK_777 in stack trace',
        affectedTarget: 'POST /api/feedback',
        fixHint: 'Catch invalid JSON and return 400.',
        durationMs: 9,
      },
      {
        id: 'config/workspace-sanity',
        passed: true,
        severity: 'info',
        summary: 'Passed sanity check',
        evidence: 'All good',
        durationMs: 1,
      },
    ];

    const discovery = {
      ...createEmptyDiscovery('/tmp/demo app'),
      isNextJs: true,
      nextVersion: '16.0.0',
      routerType: 'app' as const,
      envFiles: [{ filePath: '.env.local', keys: ['DATABASE_URL', 'NEXT_PUBLIC_PUBLISHABLE_KEY'] }],
    };

    const audit: AuditRunResult = {
      targetPath: '/tmp/demo app',
      effectiveUrl: 'http://127.0.0.1:3000/?session=url_secret_333',
      discovery,
      results: rawResults.map((r) => scrubCheckResult(r, auth)),
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 28,
    };

    return { audit, auth };
  }

  it('produces valid, redacted JSON report output with deterministic scorecard', () => {
    const { audit, auth } = buildSampleAudit();
    const jsonText = formatJsonAuditReport(audit, auth);
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;

    expect(parsed['launchGate']).toBe('FAIL');
    expect(parsed['effectiveUrl']).toBe('http://127.0.0.1:3000/?session=[REDACTED]');
    expect(parsed['scorecard']).toEqual({
      total: 5,
      passed: 1,
      failed: 4,
      skipped: 0,
      severities: {
        critical: 1,
        high: 1,
        medium: 1,
        low: 1,
        info: 0,
      },
    });

    expect(jsonText).not.toContain('super_secret_token_A_999');
    expect(jsonText).not.toContain('super_secret_token_B_888');
    expect(jsonText).not.toContain('acct-secret-1');
    expect(jsonText).not.toContain('query_secret_555');
    expect(jsonText).not.toContain('url_secret_333');
    expect(jsonText).not.toContain('FAKE_DOSSIER_LEAK_777');
    expect(jsonText).toContain('sk_live_***77');
  });

  it('generates severity-ordered Markdown Fix Dossiers with exact rerun commands and writes to disk', async () => {
    const { audit, auth } = buildSampleAudit();
    const cmd = formatTargetedRerunCommand({
      targetInput: '/tmp/demo app',
      checkId: 'auth/idor-cross-account',
      noServer: false,
      noBrowser: true,
      ignoreRoutes: ['/api/reset'],
      authConfigPath: './my auth.json',
    });
    expect(cmd).toBe(
      "crashtest run '/tmp/demo app' --only auth/idor-cross-account --no-browser --ignore-routes /api/reset --auth-config './my auth.json'",
    );

    const markdown = formatFixDossier(audit, {
      targetInput: 'test-fixtures/victim-app',
      noBrowser: true,
      ignoreRoutes: ['/api/reset'],
      auth,
    });

    const critIdx = markdown.indexOf('## CRITICAL (1)');
    const highIdx = markdown.indexOf('## HIGH (1)');
    const medIdx = markdown.indexOf('## MEDIUM (1)');
    const lowIdx = markdown.indexOf('## LOW (1)');
    expect(critIdx).toBeGreaterThan(-1);
    expect(critIdx).toBeLessThan(highIdx);
    expect(highIdx).toBeLessThan(medIdx);
    expect(medIdx).toBeLessThan(lowIdx);

    expect(markdown).not.toContain('config/workspace-sanity');
    expect(markdown).toContain('crashtest run test-fixtures/victim-app --only auth/idor-cross-account --no-browser --ignore-routes /api/reset');
    expect(markdown).toContain('````text');

    expect(markdown).not.toContain('super_secret_token_A_999');
    expect(markdown).not.toContain('super_secret_token_B_888');
    expect(markdown).not.toContain('query_secret_555');
    expect(markdown).not.toContain('FAKE_DOSSIER_LEAK_777');
    expect(markdown).not.toContain('--user-a-header');
    expect(markdown).not.toContain('--user-b-header');

    const tmpDir = await createTempDir();
    const targetFile = join(tmpDir, 'nested', 'FIX_DOSSIER.md');
    const saved = await writeFixDossier(targetFile, markdown);
    expect(saved).toBe(resolve(targetFile));
    const onDisk = await readFile(saved, 'utf8');
    expect(onDisk).toBe(markdown);
  });
});
