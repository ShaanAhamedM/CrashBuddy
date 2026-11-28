import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';

const CHECK_ID = 'config/leaked-client-secrets';

const SENSITIVE_PUBLIC_KEY_RE =
  /(?:^|_)(?:SECRET|SERVICE_ROLE|PRIVATE_KEY|API_SECRET|PASSWORD|TOKEN|AUTH_KEY|DB_URL|DATABASE_URL)(?:_|$)/i;

interface ExposedKeyFinding {
  readonly filePath: string;
  readonly key: string;
}

function isExposedClientSecretKey(key: string): boolean {
  if (!key.startsWith('NEXT_PUBLIC_')) {
    return false;
  }
  const suffix = key.slice('NEXT_PUBLIC_'.length);
  return SENSITIVE_PUBLIC_KEY_RE.test(suffix);
}

/** Flags NEXT_PUBLIC_* environment keys whose names suggest server-only secrets. */
export const leakedClientSecretsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Leaked Client Environment Secrets',
  category: 'config',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const findings: ExposedKeyFinding[] = [];

    for (const envFile of ctx.discovery.envFiles) {
      for (const key of envFile.keys) {
        if (isExposedClientSecretKey(key)) {
          findings.push({ filePath: envFile.filePath, key });
        }
      }
    }

    if (findings.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No sensitive NEXT_PUBLIC_* environment variable names detected.',
        evidence: `Scanned ${ctx.discovery.envFiles.length} .env* file(s) (key names only).`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const affectedFiles = Array.from(new Set(findings.map((finding) => finding.filePath)));
    const evidenceLines = findings.map((finding) => `${finding.filePath}: ${finding.key}`);

    return {
      id: CHECK_ID,
      passed: false,
      severity: 'critical',
      summary: `Found ${findings.length} secret-like NEXT_PUBLIC_* env key(s) exposed to client bundles.`,
      evidence: evidenceLines.join('; '),
      affectedTarget: affectedFiles.join(', '),
      fixHint:
        'Remove the NEXT_PUBLIC_ prefix from secret keys so Next.js keeps them strictly on the server, and rotate any exposed credentials.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
