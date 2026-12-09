import { afterEach, describe, expect, it } from 'vitest';
import { committedEnvFilesCheck } from '../src/checks/project/committed-env-files.js';
import { debugModeOnCheck } from '../src/checks/project/debug-mode-on.js';
import { hardcodedSecretsCheck } from '../src/checks/project/hardcoded-secrets.js';
import { scrubCheckResult, type AuditRunResult } from '../src/core/audit-runner.js';
import { formatFixDossier } from '../src/core/format-dossier.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

async function contextFor(files: Record<string, string>): Promise<CheckContext> {
  const root = await createTempDir();
  await writeFixtureFiles(root, files);
  return { targetPath: root, discoveredRoutes: [], discovery: await discoverProject(root) };
}

describe('checks that read project files say which file and line', () => {
  it('points at the line of a hard-coded key', async () => {
    const key = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
    const ctx = await contextFor({
      'src/pay.ts': `import x from 'x';\n\nconst stripeKey = '${key}';\n`,
    });
    const result = await hardcodedSecretsCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.locations).toEqual([{ file: 'src/pay.ts', line: 3 }]);
    // Locations never carry the secret itself.
    expect(JSON.stringify(result.locations)).not.toContain(key);
  });

  it('points at each file when several have problems, in a steady order', async () => {
    const key = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
    const ctx = await contextFor({
      'b/second.ts': `const k = '${key}';\n`,
      'a/first.ts': `// header\nconst k = '${key}';\n`,
    });
    const result = await hardcodedSecretsCheck.run(ctx);
    expect(result.locations).toEqual([
      { file: 'a/first.ts', line: 2 },
      { file: 'b/second.ts', line: 1 },
    ]);
  });

  it('keeps at most ten locations', async () => {
    const key = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
    const files: Record<string, string> = {};
    for (let index = 0; index < 14; index += 1) {
      files[`src/file-${String(index).padStart(2, '0')}.ts`] = `const k = '${key}';\n`;
    }
    const result = await hardcodedSecretsCheck.run(await contextFor(files));
    expect(result.locations).toHaveLength(10);
  });

  it('points at a debug flag left on', async () => {
    const ctx = await contextFor({
      'package.json': JSON.stringify({ dependencies: { express: '4' } }),
      '.env.production': 'NODE_ENV=production\nDEBUG=true\n',
      'settings.py': 'DEBUG = True\n',
    });
    const result = await debugModeOnCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.locations?.length ?? 0).toBeGreaterThan(0);
    for (const location of result.locations ?? []) {
      expect(location.file).not.toBe('');
      expect(location.line).toBeGreaterThanOrEqual(1);
    }
  });

  it('points at an env file that is not ignored', async () => {
    const ctx = await contextFor({
      '.gitignore': 'node_modules/\n',
      '.env': 'PORT=3000\nDB_PASSWORD=real_password_123\n',
    });
    const result = await committedEnvFilesCheck.run(ctx);
    expect(result.passed).toBe(false);
    expect(result.locations?.some((location) => location.file === '.env')).toBe(true);
  });

  it('leaves locations out when a check passes', async () => {
    const result = await hardcodedSecretsCheck.run(
      await contextFor({ 'src/a.ts': 'export {};\n' }),
    );
    expect(result.passed).toBe(true);
    expect(result.locations).toBeUndefined();
  });
});

describe('locations in reports', () => {
  const failing: CheckResult = {
    id: 'config/hardcoded-secrets',
    passed: false,
    severity: 'high',
    summary: 'Found a hard-coded key.',
    evidence: 'src/pay.ts:3  key found',
    affectedTarget: 'src/pay.ts',
    locations: [{ file: 'src/pay.ts', line: 3 }, { file: 'Dockerfile' }],
    fixHint: 'Move it to an environment variable.',
    durationMs: 1,
  };

  function auditOf(results: readonly CheckResult[]): AuditRunResult {
    return {
      targetPath: '/tmp/shop',
      discovery: createEmptyDiscovery('/tmp/shop'),
      results,
      launchGatePassed: false,
      cleanupFailed: false,
      durationMs: 5,
    };
  }

  it('shows file and line in the Fix Dossier, and just the file when no line is known', () => {
    const dossier = formatFixDossier(auditOf([failing]), { targetInput: '/tmp/shop' });
    expect(dossier).toContain('- **Locations**: `src/pay.ts:3`, `Dockerfile`');
  });

  it('shows no Locations line when a result has none', () => {
    const { locations: _omitted, ...withoutLocations } = failing;
    const dossier = formatFixDossier(auditOf([withoutLocations]), { targetInput: '/tmp/shop' });
    expect(dossier).not.toContain('**Locations**');
  });

  it('hides secrets that appear in a file path when results are scrubbed', () => {
    const key = ['sk', 'live', '51HxZk39xQabcdefghijklmnop'].join('_');
    const scrubbed = scrubCheckResult({
      ...failing,
      locations: [{ file: `config/${key}.json`, line: 2 }],
    });
    expect(JSON.stringify(scrubbed.locations)).not.toContain(key);
    expect(scrubbed.locations?.[0]?.line).toBe(2);
  });
});
