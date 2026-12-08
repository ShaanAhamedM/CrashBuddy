import { sanitizeForTerminal } from '../../core/terminal-text.js';

const MAX_FINDINGS_PER_SCAN = 20;

const KNOWN_SECRET_PREFIX_RE =
  /^(sk_live_|sk_test_|rk_live_|rk_test_|sk-proj-|sk-ant-|github_pat_|gh[pousr]_|AKIA|supabase_service_role_|sb_secret_|whsec_|xox[abprs]-)/i;

// Vendor documentation keys and obvious fillers must never be reported as leaked secrets.
const PLACEHOLDER_SECRET_RE = /EXAMPLE|PLACEHOLDER|YOUR[_-]|XXXX|CHANGEME|DUMMY/i;
const TEST_MODE_KEY_RE = /^(?:sk|rk|pk)_test_/i;
const REPEATED_CHARACTER_RE = /(.)\1{7,}/;
const PLACEHOLDER_DB_PASSWORD_RE =
  /^(?:password|passwd|pass|pwd|secret|changeme|\*+|x+|\[.*\]|<.*>|\$\{?.*|%s|\{\{.*)$/i;
const LOCAL_DB_HOST_RE = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?)$/i;
const DB_URL_CREDENTIALS_RE = /^([a-z][a-z0-9+.-]*):\/\/([^/\s:@]+):([^/\s@]+)@([^/\s:?#]+)/i;

/** True when a matched token is a vendor example, test-mode key or filler rather than a real secret. */
export function isPlaceholderSecret(raw: string): boolean {
  return (
    PLACEHOLDER_SECRET_RE.test(raw) || TEST_MODE_KEY_RE.test(raw) || REPEATED_CHARACTER_RE.test(raw)
  );
}

/** Database URLs only count when they carry a real-looking password for a non-local host. */
function isRealDatabaseCredentialUrl(url: string): boolean {
  const match = DB_URL_CREDENTIALS_RE.exec(url);
  if (match === null) {
    return false;
  }
  const password = match[3] ?? '';
  const host = match[4] ?? '';
  return (
    password.length >= 6 &&
    !PLACEHOLDER_DB_PASSWORD_RE.test(password) &&
    !LOCAL_DB_HOST_RE.test(host) &&
    !isPlaceholderSecret(url)
  );
}

const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

// Matches quoted JS/JSON assignments (`SERVICE_ROLE_KEY: "token"`) or `KEY=token` storage pairs.
const CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE =
  /\b[A-Z0-9_]*SERVICE_ROLE(?:_KEY)?\b(?:\s*[:=]\s*(["'`])([A-Za-z0-9._-]{16,})\1|=\s*([A-Za-z0-9._-]{16,})(?=[\s;,&]|$))/gi;

const NON_SECRET_PLACEHOLDER_RE =
  /^(?:undefined|null|true|false|process\.env|import\.meta|globalthis|window\.|placeholder|your[_-]|example[_-]|replace[_-]|missing|not[_-]configured|configure[_-])/i;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

interface SecretPatternRule {
  readonly kind: string;
  readonly regex: RegExp;
  /** Optional extra filter applied to each regex match before it is reported. */
  readonly accept?: (match: string) => boolean;
}

const DIRECT_SECRET_RULES: readonly SecretPatternRule[] = [
  {
    kind: 'Stripe Secret Key',
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{8,}\b/g,
  },
  {
    kind: 'AWS Access Key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    kind: 'GitHub Token',
    regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  },
  {
    kind: 'AI Provider Secret Key',
    regex: /\bsk-(?:proj|ant)-[A-Za-z0-9_-]{12,}\b/g,
  },
  {
    kind: 'Private Key PEM Block',
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/g,
  },
  {
    kind: 'Supabase Service Role Key',
    regex: /\b(?:supabase_service_role_[A-Za-z0-9_-]{8,}|sb_secret_[A-Za-z0-9_-]{16,})\b/gi,
  },
  {
    kind: 'Stripe Webhook Signing Secret',
    regex: /\bwhsec_[A-Za-z0-9]{16,}\b/g,
  },
  {
    kind: 'Slack Token',
    regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    kind: 'Database URL with Credentials',
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?):\/\/[^\s:@/'"`<>\\]+:[^\s@/'"`<>\\]+@[^\s'"`<>\\]+/gi,
    accept: isRealDatabaseCredentialUrl,
  },
];

export interface SecretFinding {
  readonly kind: string;
  readonly source: string;
  readonly redacted: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Redacts a raw secret token while preserving a short type prefix and (only when enough
 * characters remain masked) the final two characters. Output is terminal-sanitized.
 */
export function redactSecret(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('BEGIN ') && trimmed.includes('PRIVATE KEY')) {
    return '-----BEGIN PRIVATE KEY-----***[REDACTED]';
  }
  const urlWithCredentials = /^([a-z][a-z0-9+.-]*):\/\/[^/\s]*@/i.exec(trimmed);
  if (urlWithCredentials !== null) {
    // Never expose any part of a URL's user:password section or host.
    return sanitizeForTerminal(`${urlWithCredentials[1] ?? 'db'}://***[REDACTED]`);
  }
  if (trimmed.length <= 8) {
    return '***';
  }

  const prefixMatch = KNOWN_SECRET_PREFIX_RE.exec(trimmed);
  const prefix =
    prefixMatch?.[1] ?? trimmed.slice(0, Math.min(6, Math.max(2, Math.floor(trimmed.length / 4))));
  // Only expose trailing 2 characters when at least 6 characters of secret material are masked.
  const suffix = trimmed.length >= prefix.length + 8 ? trimmed.slice(-2) : '';
  return sanitizeForTerminal(`${prefix}***${suffix}`);
}

/**
 * Scrubs any secret signatures embedded inside arbitrary strings (such as storage key names,
 * URLs, or error messages) so raw secret material can never leak into evidence or logs.
 */
export function redactSecretsInText(text: string): string {
  if (text.length === 0) {
    return text;
  }

  let scrubbed = text;
  for (const rule of DIRECT_SECRET_RULES) {
    const cloned = new RegExp(rule.regex.source, rule.regex.flags);
    scrubbed = scrubbed.replace(cloned, (match) => redactSecret(match));
  }

  const jwtClone = new RegExp(JWT_RE.source, JWT_RE.flags);
  scrubbed = scrubbed.replace(jwtClone, (token) =>
    isSupabaseServiceRoleJwt(token) ? redactSecret(token) : token,
  );

  return sanitizeForTerminal(scrubbed);
}

function isSupabaseServiceRoleJwt(jwt: string): boolean {
  const parts = jwt.split('.');
  const payloadSegment = parts[1];
  if (payloadSegment === undefined || !BASE64URL_RE.test(payloadSegment)) {
    return false;
  }

  const padded = payloadSegment.replace(/-/g, '+').replace(/_/g, '/');
  const padLength = (4 - (padded.length % 4)) % 4;
  const decoded = Buffer.from(`${padded}${'='.repeat(padLength)}`, 'base64').toString('utf8');

  try {
    const parsed: unknown = JSON.parse(decoded);
    return (
      isRecord(parsed) &&
      typeof parsed['role'] === 'string' &&
      parsed['role'].toLowerCase() === 'service_role'
    );
  } catch (parseError: unknown) {
    if (parseError instanceof SyntaxError) {
      return false;
    }
    throw new Error('Unexpected failure parsing JWT payload during secret scan.', {
      cause: parseError,
    });
  }
}

function looksLikeContextualSecretValue(candidate: string): boolean {
  if (NON_SECRET_PLACEHOLDER_RE.test(candidate)) {
    return false;
  }
  if (/^(?:eyJ|sb_secret_|sbp_|supabase_service_role_)/i.test(candidate)) {
    return true;
  }
  // Reject plain camelCase JS identifiers or snake_case English labels that lack digits.
  return /\d/.test(candidate);
}

function recordFinding(
  findings: SecretFinding[],
  seenKeys: Set<string>,
  kind: string,
  safeSource: string,
  rawSecret: string,
): void {
  if (findings.length >= MAX_FINDINGS_PER_SCAN) {
    return;
  }
  const redacted = redactSecret(rawSecret);
  const dedupeKey = `${kind}|${safeSource}|${redacted}`;
  if (seenKeys.has(dedupeKey)) {
    return;
  }
  seenKeys.add(dedupeKey);
  findings.push({ kind, source: safeSource, redacted });
}

/**
 * Scans client-facing text for leaked secret tokens and returns strictly redacted findings.
 * Both `redacted` and `source` are scrubbed so raw secrets can never escape via storage keys or URLs.
 */
export function scanTextForSecrets(text: string, source: string): readonly SecretFinding[] {
  if (text.length === 0) {
    return [];
  }

  const safeSource = redactSecretsInText(source);
  const findings: SecretFinding[] = [];
  const seenKeys = new Set<string>();

  for (const rule of DIRECT_SECRET_RULES) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let match = regex.exec(text);
    while (match !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
      const token = match[0];
      if (!isPlaceholderSecret(token) && (rule.accept === undefined || rule.accept(token))) {
        recordFinding(findings, seenKeys, rule.kind, safeSource, token);
      }
      match = regex.exec(text);
    }
  }

  const contextualRe = new RegExp(
    CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE.source,
    CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE.flags,
  );
  let envMatch = contextualRe.exec(text);
  while (envMatch !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
    const capturedToken = envMatch[2] ?? envMatch[3];
    if (capturedToken !== undefined && looksLikeContextualSecretValue(capturedToken)) {
      recordFinding(findings, seenKeys, 'Supabase Service Role Key', safeSource, capturedToken);
    }
    envMatch = contextualRe.exec(text);
  }

  const jwtRe = new RegExp(JWT_RE.source, JWT_RE.flags);
  let jwtMatch = jwtRe.exec(text);
  while (jwtMatch !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
    const token = jwtMatch[0];
    if (isSupabaseServiceRoleJwt(token)) {
      recordFinding(findings, seenKeys, 'Supabase Service Role JWT', safeSource, token);
    }
    jwtMatch = jwtRe.exec(text);
  }

  return findings;
}
