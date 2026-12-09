import { chmod, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkRequiresServer,
  formatCheckCatalog,
  getRegisteredCheckCatalog,
} from '../src/checks/catalog.js';
import { parseHttpBaseUrl } from '../src/checks/http-probe.js';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import { parseIgnoreRoutesOption } from '../src/checks/route-filter.js';
import {
  parseOnlyCheckIds,
  runAudit,
  scrubCheckResult,
  selectCheckPlugins,
  validateTargetDirectory,
  type AuditRunResult,
} from '../src/core/audit-runner.js';
import {
  formatFixDossier,
  formatJsonAuditReport,
  formatTargetedRerunCommand,
  quoteShellArgIfNeeded,
  validateDossierFilePath,
  writeFixDossier,
} from '../src/core/format-dossier.js';
import { createCli } from '../src/cli.js';
import { formatAuditReport } from '../src/core/format-report.js';
import { getActiveManagedProcessCount } from '../src/harness/process-tree.js';
import type { AuthConfig } from '../src/types/auth.js';
import type { CheckPlugin, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';
import { parseJsonRecord } from './helpers/json.js';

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
    ).toThrow(/Unknown check ID\(s\): auth\/does-not-exist.*crashbuddy list/);
  });

  it('lists all registered checks with categories and descriptions', () => {
    const catalog = getRegisteredCheckCatalog();
    expect(catalog).toHaveLength(DEFAULT_CHECK_PLUGINS.length);
    for (const entry of catalog) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(entry.description.trim().length).toBeGreaterThan(10);
    }

    const formatted = formatCheckCatalog(catalog);
    expect(formatted).toContain(`Registered CrashBuddy Checks (${String(DEFAULT_CHECK_PLUGINS.length)}):`);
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
    expect(JSON.stringify(audit)).not.toContain('sk_live_FAKE_CRASHBUDDY_KEY_12345');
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
    const parsed = parseJsonRecord(jsonText);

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
      port: 4321,
      allowRemoteLoad: true,
      noServer: false,
      noBrowser: true,
      ignoreRoutes: ['/api/reset'],
      authConfigPath: './my auth.json',
      platform: 'linux',
    });
    expect(cmd).toBe(
      "crashbuddy run '/tmp/demo app' --only auth/idor-cross-account --force-build --port 4321 --allow-remote-load --no-browser --ignore-routes /api/reset --auth-config './my auth.json'",
    );

    const hostQuotedTarget = quoteShellArgIfNeeded('C:\\Projects\\My App');
    const hostQuotedAuthCfg = quoteShellArgIfNeeded('C:\\Projects\\My App\\auth config.json');
    const hostCmd = formatTargetedRerunCommand({
      targetInput: 'C:\\Projects\\My App',
      checkId: 'concurrency/double-spend-race',
      url: 'https://staging.example.com',
      port: 3005,
      allowRemoteLoad: true,
      authConfigPath: 'C:\\Projects\\My App\\auth config.json',
      auth,
    });
    expect(hostCmd).toBe(
      `crashbuddy run ${hostQuotedTarget} --only concurrency/double-spend-race --url https://staging.example.com --port 3005 --allow-remote-load --auth-config ${hostQuotedAuthCfg}`,
    );
    expect(hostCmd).not.toContain('--user-a-header');
    expect(hostCmd).not.toContain('--user-b-header');
    expect(hostCmd).not.toContain('super_secret_token_A_999');
    expect(hostCmd).not.toContain('super_secret_token_B_888');

    const markdown = formatFixDossier(audit, {
      targetInput: 'test-fixtures/victim-app',
      port: 4100,
      allowRemoteLoad: true,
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
    expect(markdown).toContain(
      'crashbuddy run test-fixtures/victim-app --only auth/idor-cross-account --force-build --port 4100 --allow-remote-load --no-browser --ignore-routes /api/reset',
    );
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

  it('includes --force-build in re-check commands for server-needing checks and omits it for static checks', () => {
    // Check catalog metadata accurately distinguishes static vs server-needing checks.
    const catalog = getRegisteredCheckCatalog();
    const byId = new Map(catalog.map((entry) => [entry.id, entry]));
    expect(byId.get('config/leaked-client-secrets')?.requiresServer).toBe(false);
    expect(byId.get('auth/unprotected-server-actions')?.requiresServer).toBe(false);
    expect(byId.get('config/workspace-sanity')?.requiresServer).toBe(false);
    expect(byId.get('auth/idor-cross-account')?.requiresServer).toBe(true);
    expect(byId.get('auth/open-admin-routes')?.requiresServer).toBe(true);
    expect(byId.get('browser/page-health-and-hydration')?.requiresServer).toBe(true);
    expect(byId.get('cage/read-only-filesystem')?.requiresServer).toBe(true);
    expect(checkRequiresServer('config/leaked-client-secrets')).toBe(false);
    expect(checkRequiresServer('auth/unprotected-server-actions')).toBe(false);
    expect(checkRequiresServer('auth/open-admin-routes')).toBe(true);

    // Server-needing checks include --force-build so fixes are rebuilt before re-checking.
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --force-build');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'browser/page-health-and-hydration',
      }),
    ).toBe('crashbuddy run . --only browser/page-health-and-hydration --force-build');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'cage/read-only-filesystem',
      }),
    ).toBe('crashbuddy run . --only cage/read-only-filesystem --force-build');

    // Static source-file checks do not need a build and omit --force-build.
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'config/leaked-client-secrets',
      }),
    ).toBe('crashbuddy run . --only config/leaked-client-secrets');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/unprotected-server-actions',
      }),
    ).toBe('crashbuddy run . --only auth/unprotected-server-actions');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'config/workspace-sanity',
      }),
    ).toBe('crashbuddy run . --only config/workspace-sanity');

    // When --no-server is requested, --force-build is omitted even for server-needing checks.
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
        noServer: true,
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --no-server');

    // Derives behavior dynamically from plugin metadata rather than a hardcoded ID list.
    const customPlugins: readonly CheckPlugin[] = [
      {
        id: 'custom/runtime-probe',
        name: 'Custom Runtime Probe',
        category: 'chaos',
        requiresServer: true,
        run(): Promise<CheckResult> {
          throw new Error('not executed');
        },
      },
      {
        id: 'custom/static-lint',
        name: 'Custom Static Lint',
        category: 'config',
        requiresServer: false,
        run(): Promise<CheckResult> {
          throw new Error('not executed');
        },
      },
    ];
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'custom/runtime-probe',
        plugins: customPlugins,
      }),
    ).toBe('crashbuddy run . --only custom/runtime-probe --force-build');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'custom/static-lint',
        plugins: customPlugins,
      }),
    ).toBe('crashbuddy run . --only custom/static-lint');

    // Fix Dossier combines both kinds cleanly in the same report.
    const mixedAudit: AuditRunResult = {
      targetPath: '/tmp/mixed-app',
      discovery: { ...createEmptyDiscovery('/tmp/mixed-app'), isNextJs: true },
      results: [
        {
          id: 'auth/open-admin-routes',
          passed: false,
          severity: 'critical',
          summary: 'Admin route accessible without auth',
          evidence: 'GET /admin returned 200',
          affectedTarget: '/admin',
          fixHint: 'Require admin session.',
          durationMs: 12,
        },
        {
          id: 'config/leaked-client-secrets',
          passed: false,
          severity: 'critical',
          summary: 'Secret key exposed via NEXT_PUBLIC_',
          evidence: '.env.local: NEXT_PUBLIC_STRIPE_SECRET_KEY',
          affectedTarget: '.env.local',
          fixHint: 'Remove NEXT_PUBLIC_ prefix.',
          durationMs: 2,
        },
        {
          id: 'auth/unprotected-server-actions',
          passed: false,
          severity: 'high',
          summary: 'Server action missing auth check',
          evidence: 'src/app/actions.ts: deleteUser',
          affectedTarget: 'src/app/actions.ts',
          fixHint: 'Verify session inside action.',
          durationMs: 5,
        },
      ],
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 19,
    };

    const dossier = formatFixDossier(mixedAudit, { targetInput: '.' });
    expect(dossier).toContain('```bash\ncrashbuddy run . --only auth/open-admin-routes --force-build\n```');
    expect(dossier).toContain('```bash\ncrashbuddy run . --only config/leaked-client-secrets\n```');
    expect(dossier).toContain('```bash\ncrashbuddy run . --only auth/unprotected-server-actions\n```');
    expect(dossier).not.toContain('config/leaked-client-secrets --force-build');
    expect(dossier).not.toContain('auth/unprotected-server-actions --force-build');
  });

  it('leaves --force-build out of the re-check commands for projects that are not Next.js', () => {
    const audit: AuditRunResult = {
      targetPath: '/tmp/express-app',
      discovery: createEmptyDiscovery('/tmp/express-app'),
      results: [
        {
          id: 'auth/open-admin-routes',
          passed: false,
          severity: 'critical',
          summary: 'Admin route accessible without auth',
          evidence: 'GET /admin returned 200',
          affectedTarget: '/admin',
          fixHint: 'Require admin session.',
          durationMs: 12,
        },
      ],
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 12,
    };
    const dossier = formatFixDossier(audit, { targetInput: '.' });
    expect(dossier).toContain('```bash\ncrashbuddy run . --only auth/open-admin-routes\n```');
    expect(dossier).not.toContain('--force-build');
  });

  it('includes scrubbed --url and omits --force-build in re-check commands when an external URL is used', () => {
    // External URL present -> includes --url and omits --force-build (even for server-needing checks or explicit forceBuild: true).
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
        url: 'http://localhost:3000',
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --url http://localhost:3000');

    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
        url: '  http://127.0.0.1:4123  ',
        forceBuild: true,
        noBrowser: true,
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --url http://127.0.0.1:4123 --no-browser');

    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'config/leaked-client-secrets',
        url: 'https://preview.example.com/app',
      }),
    ).toBe('crashbuddy run . --only config/leaked-client-secrets --url https://preview.example.com/app');

    // URL with userinfo credentials, query string (key=value and bare), fragment, and auth secret must be scrubbed and shell-quoted.
    const auth: AuthConfig = {
      userA: {
        headers: { Authorization: 'Bearer rerun_auth_secret_999' },
      },
    };
    const scrubbedCmd = formatTargetedRerunCommand({
      targetInput: '.',
      checkId: 'auth/idor-cross-account',
      url: 'https://alice:url_pass_secret_333@preview.example.com/rerun_auth_secret_999?token=qp_tok_444&bare_secret#frag=555',
      auth,
      platform: 'linux',
    });
    expect(scrubbedCmd).toBe(
      "crashbuddy run . --only auth/idor-cross-account --url 'https://[REDACTED]@preview.example.com/[REDACTED]?token=[REDACTED]&[REDACTED]#[REDACTED]'",
    );
    expect(scrubbedCmd).not.toContain('alice');
    expect(scrubbedCmd).not.toContain('url_pass_secret_333');
    expect(scrubbedCmd).not.toContain('rerun_auth_secret_999');
    expect(scrubbedCmd).not.toContain('qp_tok_444');
    expect(scrubbedCmd).not.toContain('bare_secret');
    expect(scrubbedCmd).not.toContain('frag=555');
    expect(scrubbedCmd).not.toContain('--force-build');

    // URL containing spaces or shell characters must be shell-quoted safely.
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
        url: "https://preview.example.com/my app/it's",
        platform: 'linux',
      }),
    ).toBe(
      "crashbuddy run . --only auth/open-admin-routes --url 'https://preview.example.com/my app/it'\\''s'",
    );

    // No URL (or blank URL) preserves existing behavior including --force-build for server-needing checks.
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --force-build');
    expect(
      formatTargetedRerunCommand({
        targetInput: '.',
        checkId: 'auth/open-admin-routes',
        url: '   ',
      }),
    ).toBe('crashbuddy run . --only auth/open-admin-routes --force-build');

    // formatFixDossier plumbs rerunContext.url into every re-check command and omits --force-build,
    // while omitting --url when audit.effectiveUrl came from a local server (rerunContext.url unset).
    const { audit, auth: sampleAuth } = buildSampleAudit();
    const externalUrlDossier = formatFixDossier(audit, {
      targetInput: 'test-fixtures/victim-app',
      url: 'https://alice:url_pass_secret_333@preview.example.com/?token=qp_tok_444#frag=555',
      noBrowser: true,
      auth: sampleAuth,
      platform: 'linux',
    });
    expect(externalUrlDossier).toContain(
      "crashbuddy run test-fixtures/victim-app --only auth/idor-cross-account --url 'https://[REDACTED]@preview.example.com/?token=[REDACTED]#[REDACTED]' --no-browser",
    );
    expect(externalUrlDossier).not.toContain('--force-build');
    expect(externalUrlDossier).not.toContain('url_pass_secret_333');
    expect(externalUrlDossier).not.toContain('qp_tok_444');
    expect(externalUrlDossier).not.toContain('frag=555');

    const localServerDossier = formatFixDossier(audit, {
      targetInput: 'test-fixtures/victim-app',
      noBrowser: true,
      auth: sampleAuth,
    });
    expect(localServerDossier).toContain(
      'crashbuddy run test-fixtures/victim-app --only auth/idor-cross-account --force-build --no-browser',
    );
    expect(localServerDossier).not.toContain('--url');
    expect(localServerDossier).not.toContain('--port');
    expect(localServerDossier).not.toContain('--allow-remote-load');
  });

  it('plumbs --port and --allow-remote-load through CLI dossier output while never emitting secret header flags', async () => {
    const projectDir = await createTempDir('crashbuddy dossier dir ');
    await writeFixtureFiles(projectDir, {
      'package.json': JSON.stringify({ dependencies: { next: '16.0.0' } }),
      '.env': 'NEXT_PUBLIC_STRIPE_SECRET_KEY=sk_live_FAKE_CLI_TEST_123\n',
    });
    const dossierPath = join(projectDir, 'FIX_DOSSIER.md');

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const prevExitCode = process.exitCode;
    try {
      const cli = createCli();
      await cli.parseAsync([
        'node',
        'crashbuddy',
        'run',
        projectDir,
        '--only',
        'config/leaked-client-secrets',
        '--no-server',
        '--port',
        '4567',
        '--allow-remote-load',
        '--user-a-header',
        'Authorization: Bearer cli_secret_header_value_999',
        '--user-b-header',
        'Authorization: Bearer cli_secret_header_value_888',
        '--dossier',
        dossierPath,
        '--json',
      ]);
    } finally {
      process.exitCode = prevExitCode;
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }

    const writtenDossier = await readFile(dossierPath, 'utf8');
    const expectedTargetArg = quoteShellArgIfNeeded(projectDir);
    expect(writtenDossier).toContain(
      `crashbuddy run ${expectedTargetArg} --only config/leaked-client-secrets --port 4567 --allow-remote-load --no-server`,
    );
    expect(writtenDossier).not.toContain('--user-a-header');
    expect(writtenDossier).not.toContain('--user-b-header');
    expect(writtenDossier).not.toContain('cli_secret_header_value_999');
    expect(writtenDossier).not.toContain('cli_secret_header_value_888');
  });
});

describe('Step 6 hostile-review regression tests (validation, redaction, Markdown safety, abort cleanup)', () => {
  it('validates targetDir, dossier paths, ignoreRoutes, and base URLs against traversal, SSRF, and credential leaks', async () => {
    const tmpDir = await createTempDir();
    await writeFixtureFiles(tmpDir, {
      'regular-file.txt': 'not a directory',
    });
    const regularFile = join(tmpDir, 'regular-file.txt');
    const missingDir = join(tmpDir, 'does-not-exist');

    // targetDir validation
    await expect(validateTargetDirectory('')).rejects.toThrow(/cannot be empty/);
    await expect(validateTargetDirectory(`${tmpDir}\0evil`)).rejects.toThrow(/control or NUL/);
    await expect(validateTargetDirectory(missingDir)).rejects.toThrow(/does not exist/);
    await expect(validateTargetDirectory(regularFile)).rejects.toThrow(/not a directory/);

    // dossier path validation
    await expect(validateDossierFilePath('')).rejects.toThrow(/cannot be empty/);
    await expect(validateDossierFilePath(`${tmpDir}/out\0.md`)).rejects.toThrow(/control or NUL/);
    await expect(validateDossierFilePath(tmpDir)).rejects.toThrow(/is a directory/);
    await expect(validateDossierFilePath(join(regularFile, 'dossier.md'))).rejects.toThrow(
      /not a directory/,
    );
    await expect(writeFixDossier(tmpDir, '# Dossier')).rejects.toThrow(/is a directory/);

    // ignoreRoutes validation
    expect(() => parseIgnoreRoutesOption(['/api/ok\r\nX-Evil: 1'])).toThrow(/control characters/);
    expect(() => parseIgnoreRoutesOption(['/api/ok\\evil'])).toThrow(/backslashes/);

    // URL validation: file://, control chars, embedded userinfo, and cloud metadata SSRF
    expect(() => parseHttpBaseUrl('file:///etc/passwd')).toThrow(/Unsupported protocol/);
    expect(() => parseHttpBaseUrl('http://127.0.0.1:3000/\r\nX-Inject: 1')).toThrow(
      /control characters/,
    );

    let credUrlErr: unknown;
    try {
      parseHttpBaseUrl('http://alice:super_secret_url_pw_999@127.0.0.1:3000/?api_key=qp_secret_1');
    } catch (err: unknown) {
      credUrlErr = err;
    }
    expect(credUrlErr).toBeInstanceOf(Error);
    if (credUrlErr instanceof Error) {
      expect(credUrlErr.message).toContain('must not embed credentials');
      expect(credUrlErr.message).not.toContain('super_secret_url_pw_999');
      expect(credUrlErr.message).not.toContain('qp_secret_1');
    }

    expect(() => parseHttpBaseUrl('http://169.254.169.254/latest/meta-data/')).toThrow(
      /blocked cloud metadata host/,
    );
    expect(() => parseHttpBaseUrl('http://169.254.170.2/v2/credentials')).toThrow(
      /blocked cloud metadata host/,
    );
    expect(() => parseHttpBaseUrl('http://metadata.google.internal/computeMetadata/v1/')).toThrow(
      /blocked cloud metadata host/,
    );
    expect(() => parseHttpBaseUrl('http://[::ffff:169.254.169.254]/latest/meta-data/')).toThrow(
      /blocked cloud metadata host/,
    );
  });

  it('scrubs URL userinfo/secrets across JSON & dossier outputs and blocks Markdown fence/heading injection', () => {
    const auth: AuthConfig = {
      userA: {
        headers: { Authorization: 'Bearer auth_secret_in_path_777' },
      },
    };
    const discovery = {
      ...createEmptyDiscovery('/tmp/app-with-sk_live_FAKE_PATH_SECRET_111'),
      isNextJs: true,
      routerType: 'app' as const,
      proxyFile: 'src/proxy-sk_live_FAKE_PROXY_SECRET_222.ts',
    };
    const audit: AuditRunResult = {
      targetPath: '/tmp/app-with-sk_live_FAKE_PATH_SECRET_111',
      effectiveUrl: 'https://alice:url_pass_secret_333@preview.example.com/?token=qp_tok_444#frag=555',
      discovery,
      discoveryFailure: 'Warning: failed with https://bob:fail_pass_666@host/?k=fail_q_777',
      results: [
        {
          id: 'config/markdown-test',
          passed: false,
          severity: 'high',
          summary: 'Broken header\n## INJECTED HEADING',
          evidence: 'Proof line',
          affectedTarget: '/api/orders/1',
          fixHint: 'Fix line 1\n## FAKE SECTION\n- malicious',
          durationMs: 3,
        },
      ],
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 10,
    };

    const jsonText = formatJsonAuditReport(audit, auth);
    expect(jsonText).not.toContain('url_pass_secret_333');
    expect(jsonText).not.toContain('qp_tok_444');
    expect(jsonText).not.toContain('frag=555');
    expect(jsonText).not.toContain('FAKE_PATH_SECRET_111');
    expect(jsonText).not.toContain('FAKE_PROXY_SECRET_222');
    expect(jsonText).not.toContain('fail_pass_666');
    expect(jsonText).not.toContain('fail_q_777');
    expect(jsonText).toContain('https://[REDACTED]@preview.example.com/?token=[REDACTED]#[REDACTED]');

    const dossier = formatFixDossier(audit, {
      targetInput: 'dir-with-```fence-breakout-and-auth_secret_in_path_777',
      authConfigPath: 'cfg-```-auth_secret_in_path_777.json',
      auth,
    });
    expect(dossier).not.toContain('auth_secret_in_path_777');
    expect(dossier).not.toContain('FAKE_PATH_SECRET_111');
    // Verify dynamic fence length > 3 prevents closing the bash fence early.
    expect(dossier).toContain('````bash');
    // Verify embedded newlines in summary and fixHint cannot create standalone Markdown headings.
    expect(dossier).not.toMatch(/^## INJECTED HEADING$/m);
    expect(dossier).not.toMatch(/^## FAKE SECTION$/m);
  });

  it('aborts runAudit immediately on AbortSignal and leaves zero orphaned server processes', async () => {
    // 1. Pre-aborted signal must fail before executing any check.
    const preAborted = new AbortController();
    preAborted.abort(new Error('cancelled before start'));
    let checkRan = false;
    const probePlugin: CheckPlugin = {
      id: 'test/abort-probe',
      name: 'Abort Probe',
      category: 'config',
      requiresServer: false,
      run(): Promise<CheckResult> {
        checkRan = true;
        return Promise.resolve({
          id: 'test/abort-probe',
          passed: true,
          severity: 'info',
          summary: 'ok',
          evidence: 'ok',
          durationMs: 1,
        });
      },
    };
    await expect(
      runAudit({
        targetDir: VICTIM_APP_DIR,
        server: false,
        browser: false,
        plugins: [probePlugin],
        signal: preAborted.signal,
      }),
    ).rejects.toThrow(/cancelled before start/);
    expect(checkRan).toBe(false);

    // 2. Mid-startup abort against a synthetic Next.js server fixture that never becomes ready
    // must kill the spawned child tree immediately and leave 0 active managed processes.
    const fakeNextDir = await createTempDir();
    await writeFixtureFiles(fakeNextDir, {
      'package.json': JSON.stringify({
        name: 'slow-next-fixture',
        dependencies: { next: '16.0.0' },
      }),
      'src/app/page.tsx': 'export default function Page() { return null; }\n',
      '.next/BUILD_ID': 'fake-build-id\n',
      'node_modules/next/package.json': JSON.stringify({
        name: 'next',
        bin: { next: 'dist/bin/next' },
      }),
      'node_modules/next/dist/bin/next': [
        '#!/usr/bin/env node',
        '// Deliberately stall without binding a port so startup waits until aborted.',
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    });
    await chmod(join(fakeNextDir, 'node_modules/next/dist/bin/next'), 0o755);

    const midAbort = new AbortController();
    const abortTimer = setTimeout(() => {
      midAbort.abort(new Error('client disconnected mid-startup'));
    }, 250);

    try {
      await expect(
        runAudit({
          targetDir: fakeNextDir,
          server: true,
          browser: false,
          onlyChecks: ['config/workspace-sanity'],
          signal: midAbort.signal,
        }),
      ).rejects.toThrow(/client disconnected mid-startup/);
    } finally {
      clearTimeout(abortTimer);
    }

    expect(getActiveManagedProcessCount()).toBe(0);
  }, 15_000);

  it('renders multi-line proof cleanly in CLI reports and Fix Dossiers without \\u{a} while neutralizing control chars', () => {
    const rawResult: CheckResult = {
      id: 'browser/page-health-and-hydration',
      passed: false,
      severity: 'high',
      summary: 'Multiple hydration issues\nsecond line summary',
      evidence: [
        '/shop: React hydration mismatch\u001b[31m',
        '/preferences: QuotaExceededError\rfake-overwrite',
        'Line with NUL\u0000and bidi\u202Eoverride\r\nTrailing CRLF line',
      ].join('\n'),
      affectedTarget: '/shop,\n/preferences',
      fixHint: 'Defer dynamic values to useEffect.\nWrap storage writes in try/catch.',
      durationMs: 42,
    };

    const scrubbed = scrubCheckResult(rawResult);
    expect(scrubbed.summary).toBe('Multiple hydration issues second line summary');
    expect(scrubbed.affectedTarget).toBe('/shop, /preferences');

    const report = formatAuditReport([scrubbed]);
    expect(report).not.toContain('\\u{a}');
    expect(report).not.toContain('\u001b');
    expect(report).not.toContain('\u0000');
    expect(report).not.toContain('\u202E');
    expect(report).not.toMatch(/[^\n]\r[^\n]/);
    expect(report).toContain('    Proof:    /shop: React hydration mismatch\\u{1b}[31m');
    expect(report).toContain('              /preferences: QuotaExceededError\\u{d}fake-overwrite');
    expect(report).toContain('              Line with NUL\\u{0}and bidi\\u{202e}override');
    expect(report).toContain('              Trailing CRLF line');
    expect(report).toContain('    Fix Hint: Defer dynamic values to useEffect.');
    expect(report).toContain('              Wrap storage writes in try/catch.');

    const audit: AuditRunResult = {
      targetPath: '/tmp/sample-app',
      discovery: createEmptyDiscovery('/tmp/sample-app'),
      results: [scrubbed],
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 42,
    };
    const dossier = formatFixDossier(audit, {
      targetInput: './sample-app',
    });
    expect(dossier).not.toContain('\\u{a}');
    expect(dossier).not.toContain('\u001b');
    expect(dossier).not.toContain('\u0000');
    expect(dossier).not.toContain('\u202E');
    expect(dossier).toContain('- **Proof**:\n  ```text\n');
    expect(dossier).toContain('  - /shop: React hydration mismatch\\u{1b}[31m');
    expect(dossier).toContain('  - /preferences: QuotaExceededError\\u{d}fake-overwrite');
    expect(dossier).toContain('  - Line with NUL\\u{0}and bidi\\u{202e}override');
    expect(dossier).toContain('  - Trailing CRLF line');
  });

  it('rejects dossier paths beneath an existing file ancestor or ENOTDIR upfront and names the offending component', async () => {
    const tmpDir = await createTempDir();
    await writeFixtureFiles(tmpDir, {
      'existing-file.txt': 'regular file contents',
    });
    const regularFile = join(tmpDir, 'existing-file.txt');
    const resolvedRegularFile = resolve(regularFile);

    // Real temp-file ancestor cases: direct child, nested child, and deeply nested child.
    for (const badPath of [
      join(regularFile, 'out.md'),
      join(regularFile, 'nested', 'out.md'),
      join(regularFile, 'nested', 'deeper', 'out.md'),
    ]) {
      let caught: unknown;
      try {
        await validateDossierFilePath(badPath);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      if (caught instanceof Error) {
        expect(caught.message).toContain('not a directory');
        expect(caught.message).toContain(resolvedRegularFile);
      }
    }

    // Valid nested missing directories under a real directory and overwriting an existing file remain allowed.
    const validNestedPath = join(tmpDir, 'does', 'not', 'exist', 'out.md');
    await expect(validateDossierFilePath(validNestedPath)).resolves.toBe(resolve(validNestedPath));
    await expect(validateDossierFilePath(regularFile)).resolves.toBe(resolvedRegularFile);

    // Simulated POSIX ENOTDIR when walking through a non-directory ancestor reports the offending file component.
    const makeFsError = (code: string, target: string): NodeJS.ErrnoException => {
      const err: NodeJS.ErrnoException = new Error(`${code}: ${target}`);
      err.code = code;
      return err;
    };

    const nestedUnderFile = join(regularFile, 'nested', 'out.md');
    const nestedParent = join(regularFile, 'nested');
    const resolvedNestedUnderFile = resolve(nestedUnderFile);
    const resolvedNestedParent = resolve(nestedParent);

    let posixWalkErr: unknown;
    try {
      await validateDossierFilePath(nestedUnderFile, {
        statPath: async (candidate: string) => {
          if (candidate === resolvedNestedUnderFile || candidate === resolvedNestedParent) {
            throw makeFsError('ENOTDIR', candidate);
          }
          if (candidate === resolvedRegularFile) {
            return { isDirectory: () => false };
          }
          return { isDirectory: () => true };
        },
      });
    } catch (err: unknown) {
      posixWalkErr = err;
    }
    expect(posixWalkErr).toBeInstanceOf(Error);
    if (posixWalkErr instanceof Error) {
      expect(posixWalkErr.message).toContain('not a directory');
      expect(posixWalkErr.message).toContain(resolvedRegularFile);
    }

    // Simulated ENOTDIR fallback when an ancestor returns ENOTDIR but its parent appears as a directory must still reject.
    let enotdirFallbackErr: unknown;
    try {
      await validateDossierFilePath(nestedUnderFile, {
        statPath: async (candidate: string) => {
          if (candidate === resolvedNestedUnderFile || candidate === resolvedNestedParent) {
            throw makeFsError('ENOTDIR', candidate);
          }
          return { isDirectory: () => true };
        },
      });
    } catch (err: unknown) {
      enotdirFallbackErr = err;
    }
    expect(enotdirFallbackErr).toBeInstanceOf(Error);
    if (enotdirFallbackErr instanceof Error) {
      expect(enotdirFallbackErr.message).toContain('ENOTDIR');
      expect(enotdirFallbackErr.message).toContain(resolvedNestedParent);
    }

    // Non-missing stat errors (e.g., EACCES) on an ancestor must surface with the error code and path.
    await expect(
      validateDossierFilePath(validNestedPath, {
        statPath: async (candidate: string) => {
          if (candidate === resolve(join(tmpDir, 'does'))) {
            throw makeFsError('EACCES', candidate);
          }
          throw makeFsError('ENOENT', candidate);
        },
      }),
    ).rejects.toThrow(/Unable to inspect --dossier parent directory.*EACCES/);
  });
});
