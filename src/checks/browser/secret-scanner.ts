const MAX_FINDINGS_PER_SCAN = 20;

const KNOWN_SECRET_PREFIX_RE =
  /^(sk_live_|sk_test_|rk_live_|rk_test_|sk-proj-|sk-ant-|github_pat_|gh[pousr]_|AKIA|supabase_service_role_)/;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

const CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE =
  /\b[A-Z0-9_]*SERVICE_ROLE(?:_KEY)?\b["'`\s:=]{1,8}(["'`]?)([A-Za-z0-9._-]{16,})\1/gi;

interface SecretPatternRule {
  readonly kind: string;
  readonly regex: RegExp;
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
    regex: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/g,
  },
  {
    kind: 'Supabase Service Role Key',
    regex: /\bsupabase_service_role_[A-Za-z0-9_-]{8,}\b/gi,
  },
];

export interface SecretFinding {
  readonly kind: string;
  readonly source: string;
  readonly redacted: string;
}

/**
 * Redacts a raw secret token while preserving a short type prefix and the final two characters.
 */
export function redactSecret(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes('BEGIN ') && trimmed.includes('PRIVATE KEY')) {
    return '-----BEGIN PRIVATE KEY-----***[REDACTED]';
  }
  if (trimmed.length <= 8) {
    return '***';
  }

  const prefixMatch = KNOWN_SECRET_PREFIX_RE.exec(trimmed);
  const prefix =
    prefixMatch?.[1] ?? trimmed.slice(0, Math.min(6, Math.max(2, Math.floor(trimmed.length / 4))));
  const suffix = trimmed.length > prefix.length + 4 ? trimmed.slice(-2) : '';
  return `${prefix}***${suffix}`;
}

function isSupabaseServiceRoleJwt(jwt: string): boolean {
  const parts = jwt.split('.');
  const payloadSegment = parts[1];
  if (payloadSegment === undefined) {
    return false;
  }

  try {
    const padded = payloadSegment.replace(/-/g, '+').replace(/_/g, '/');
    const padLength = (4 - (padded.length % 4)) % 4;
    const decoded = Buffer.from(`${padded}${'='.repeat(padLength)}`, 'base64').toString('utf8');
    return /"role"\s*:\s*"service_role"/i.test(decoded);
  } catch (decodeError: unknown) {
    void decodeError;
    return false;
  }
}

function recordFinding(
  findings: SecretFinding[],
  seenKeys: Set<string>,
  kind: string,
  source: string,
  rawSecret: string,
): void {
  if (findings.length >= MAX_FINDINGS_PER_SCAN) {
    return;
  }
  const redacted = redactSecret(rawSecret);
  const dedupeKey = `${kind}|${source}|${redacted}`;
  if (seenKeys.has(dedupeKey)) {
    return;
  }
  seenKeys.add(dedupeKey);
  findings.push({ kind, source, redacted });
}

/**
 * Scans client-facing text for leaked secret tokens and returns strictly redacted findings.
 */
export function scanTextForSecrets(text: string, source: string): readonly SecretFinding[] {
  if (text.length === 0) {
    return [];
  }

  const findings: SecretFinding[] = [];
  const seenKeys = new Set<string>();

  for (const rule of DIRECT_SECRET_RULES) {
    rule.regex.lastIndex = 0;
    let match = rule.regex.exec(text);
    while (match !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
      recordFinding(findings, seenKeys, rule.kind, source, match[0]);
      match = rule.regex.exec(text);
    }
  }

  CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE.lastIndex = 0;
  let envMatch = CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE.exec(text);
  while (envMatch !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
    const capturedToken = envMatch[2];
    if (capturedToken !== undefined && !/^(?:undefined|null|true|false|process\.env)/i.test(capturedToken)) {
      recordFinding(findings, seenKeys, 'Supabase Service Role Key', source, capturedToken);
    }
    envMatch = CONTEXTUAL_SUPABASE_SERVICE_ROLE_RE.exec(text);
  }

  JWT_RE.lastIndex = 0;
  let jwtMatch = JWT_RE.exec(text);
  while (jwtMatch !== null && findings.length < MAX_FINDINGS_PER_SCAN) {
    const token = jwtMatch[0];
    if (isSupabaseServiceRoleJwt(token)) {
      recordFinding(findings, seenKeys, 'Supabase Service Role JWT', source, token);
    }
    jwtMatch = JWT_RE.exec(text);
  }

  return findings;
}
