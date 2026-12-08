import { join } from 'node:path';
import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { isOversizedSourceFile } from '../../discovery/fs-utils.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';

const CHECK_ID = 'config/leaked-client-secrets';

export const PUBLIC_CLIENT_KEY_ALLOWLIST_FRAGMENTS = [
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
] as const;

const PUBLIC_CLIENT_KEY_ALLOWLIST_RES = PUBLIC_CLIENT_KEY_ALLOWLIST_FRAGMENTS.map((fragment) =>
  fragment.endsWith('_')
    ? new RegExp(`(?:^|_)${fragment}`, 'i')
    : new RegExp(`(?:^|_)${fragment}(?:_|$)`, 'i'),
);

const SENSITIVE_URL_KEY_RE =
  /(?:^|_)(?:DB_URL|DATABASE_URL|POSTGRES_URL|MONGO(?:DB)?_URI|REDIS_URL|CONNECTION_STRING)(?:_|$)/i;

const VENDOR_OR_HIGH_CONFIDENCE_SECRET_RE =
  /(?:^|_)(?:OPENAI|ANTHROPIC|STRIPE_SECRET|AWS_SECRET|TWILIO|SENDGRID|RESEND|SERVICE_ROLE|PRIVATE|SECRET|API_SECRET|PASS(?:WORD|WD)|SIGNING_KEY|ENCRYPTION_KEY|MASTER_KEY|ADMIN_KEY|SERVICE_KEY)(?:_|$)/i;

const GENERIC_TOKEN_OR_AUTH_KEY_RE = /(?:^|_)(?:TOKEN|AUTH_KEY|ACCESS_KEY)(?:_|$)/i;

const NON_SECRET_CONFIG_SUFFIX_RE =
  /_(?:MIN_LENGTH|MAX_LENGTH|LENGTH|POLICY|TTL|EXPIRY|TIMEOUT|HEADER|PARAM|ENABLED|DISABLED|URL|HOST|DOMAIN|ENDPOINT|LABEL|PLACEHOLDER)$/i;

interface ExposedKeyFinding {
  readonly filePath: string;
  readonly key: string;
}

function isAllowlistedPublicClientKey(suffix: string): boolean {
  return PUBLIC_CLIENT_KEY_ALLOWLIST_RES.some((re) => re.test(suffix));
}

function isExposedClientSecretKey(key: string): boolean {
  if (!key.startsWith('NEXT_PUBLIC_')) {
    return false;
  }
  const suffix = key.slice('NEXT_PUBLIC_'.length);
  if (SENSITIVE_URL_KEY_RE.test(suffix)) {
    return true;
  }
  if (NON_SECRET_CONFIG_SUFFIX_RE.test(suffix)) {
    return false;
  }
  if (VENDOR_OR_HIGH_CONFIDENCE_SECRET_RE.test(suffix)) {
    return true;
  }
  if (isAllowlistedPublicClientKey(suffix)) {
    return false;
  }
  return GENERIC_TOKEN_OR_AUTH_KEY_RE.test(suffix);
}

/** Flags NEXT_PUBLIC_* environment keys whose names suggest server-only secrets. */
export const leakedClientSecretsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Leaked Client Environment Secrets',
  category: 'config',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const findings: ExposedKeyFinding[] = [];
    let scannedCount = 0;
    let oversizedCount = 0;

    for (const envFile of ctx.discovery.envFiles) {
      throwIfAborted(ctx.signal);
      if (await isOversizedSourceFile(join(ctx.discovery.rootDir, envFile.filePath))) {
        oversizedCount += 1;
        continue;
      }
      scannedCount += 1;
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
        evidence: `Scanned ${scannedCount} .env* file(s) (key names only).${oversizedCount > 0 ? ` ${oversizedCount} file(s) over 1 MB were NOT scanned.` : ''}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const affectedFiles = Array.from(
      new Set(findings.map((finding) => sanitizeForTerminal(finding.filePath))),
    );
    const evidenceLines = findings.map(
      (finding) => `${sanitizeForTerminal(finding.filePath)}: ${sanitizeForTerminal(finding.key)}`,
    );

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
