import { randomBytes } from 'node:crypto';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'config/exposed-files';
const MAX_LISTED_FINDINGS = 10;

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

interface ExposedFileSpec {
  readonly path: string;
  readonly severity: CheckSeverity;
  readonly signatureName: string;
  readonly matches: (body: string, truncated: boolean) => boolean;
}

interface ExposedFinding {
  readonly path: string;
  readonly status: number;
  readonly severity: CheckSeverity;
  readonly signatureName: string;
}

function isHtmlDocument(body: string): boolean {
  return /<!doctype\s+html|<html\b/i.test(body);
}

function parseJsonRecord(body: string): Record<string, unknown> | undefined {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith('{')) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch (error: unknown) {
    // Non-JSON response bodies (for example HTML or plain text error pages) are not valid JSON manifests.
    void error;
    return undefined;
  }
}

function matchesDotenv(body: string): boolean {
  return !isHtmlDocument(body) && /^(?:export\s+)?[A-Z_][A-Z0-9_]{1,}=[^\r\n]*/m.test(body);
}

function matchesSqlDump(body: string): boolean {
  return (
    !isHtmlDocument(body) &&
    /(?:CREATE\s+TABLE|INSERT\s+INTO|DROP\s+TABLE|--\s*(?:MySQL|PostgreSQL|pg_dump|SQLite)\s+dump)/i.test(
      body,
    )
  );
}

function matchesPhpConfigBackup(body: string): boolean {
  return /<\?php|\bDB_(?:NAME|USER|PASSWORD|HOST)\b|\$table_prefix\b/i.test(body);
}

function matchesPhpInfo(body: string): boolean {
  return body.includes('phpinfo()') || /PHP Version\b/i.test(body);
}

function matchesActuatorEnv(body: string, truncated: boolean): boolean {
  const record = parseJsonRecord(body);
  if (record !== undefined) {
    return 'propertySources' in record;
  }
  return truncated && body.trimStart().startsWith('{') && body.includes('"propertySources"');
}

function matchesManifestJson(body: string, keys: readonly string[]): boolean {
  const record = parseJsonRecord(body);
  if (record === undefined) {
    return false;
  }
  return keys.some((key) => key in record);
}

const EXPOSED_FILE_SPECS: readonly ExposedFileSpec[] = [
  {
    path: '/.env',
    severity: 'critical',
    signatureName: 'dotenv key-value pairs',
    matches: matchesDotenv,
  },
  {
    path: '/.env.local',
    severity: 'high',
    signatureName: 'dotenv key-value pairs',
    matches: matchesDotenv,
  },
  {
    path: '/.env.production',
    severity: 'high',
    signatureName: 'dotenv key-value pairs',
    matches: matchesDotenv,
  },
  {
    path: '/.git/config',
    severity: 'critical',
    signatureName: 'git config [core] section',
    matches: (body) => body.includes('[core]'),
  },
  {
    path: '/.git/HEAD',
    severity: 'high',
    signatureName: 'git HEAD ref',
    matches: (body) => body.trimStart().startsWith('ref:'),
  },
  {
    path: '/.svn/entries',
    severity: 'high',
    signatureName: 'SVN entries metadata',
    matches: (body) =>
      /^(?:\d+\r?\n\s*dir\r?\n|<\?xml[\s\S]*\bwc-entries\b)/.test(body.trimStart()),
  },
  {
    path: '/.DS_Store',
    severity: 'high',
    signatureName: 'macOS DS_Store Bud1 header',
    matches: (body) => body.startsWith('Bud1') || body.startsWith('\u0000\u0000\u0000\u0001Bud1'),
  },
  {
    path: '/.htpasswd',
    severity: 'high',
    signatureName: 'htpasswd credential entries',
    matches: (body) =>
      !isHtmlDocument(body) &&
      /^[a-zA-Z0-9_.-]+:(?:\$(?:apr1|2[aby]|5|6)\$|\{SHA\}[A-Za-z0-9+/=]+|[A-Za-z0-9./]{13}$)/m.test(
        body,
      ),
  },
  {
    path: '/backup.sql',
    severity: 'critical',
    signatureName: 'SQL dump statements',
    matches: matchesSqlDump,
  },
  {
    path: '/dump.sql',
    severity: 'critical',
    signatureName: 'SQL dump statements',
    matches: matchesSqlDump,
  },
  {
    path: '/database.sql',
    severity: 'critical',
    signatureName: 'SQL dump statements',
    matches: matchesSqlDump,
  },
  {
    path: '/db.sqlite3',
    severity: 'critical',
    signatureName: 'SQLite format 3 header',
    matches: (body) => body.startsWith('SQLite format 3'),
  },
  {
    path: '/backup.zip',
    severity: 'high',
    signatureName: 'ZIP PK archive header',
    matches: (body) => body.startsWith('PK'),
  },
  {
    path: '/site.zip',
    severity: 'high',
    signatureName: 'ZIP PK archive header',
    matches: (body) => body.startsWith('PK'),
  },
  {
    path: '/phpinfo.php',
    severity: 'high',
    signatureName: 'PHP phpinfo output',
    matches: matchesPhpInfo,
  },
  {
    path: '/info.php',
    severity: 'high',
    signatureName: 'PHP phpinfo output',
    matches: matchesPhpInfo,
  },
  {
    path: '/server-status',
    severity: 'high',
    signatureName: 'Apache Server Status page',
    matches: (body) => body.includes('Apache Server Status'),
  },
  {
    path: '/actuator/env',
    severity: 'high',
    signatureName: 'Spring Actuator propertySources JSON',
    matches: matchesActuatorEnv,
  },
  {
    path: '/actuator/heapdump',
    severity: 'high',
    signatureName: 'JVM HPROF heapdump header',
    matches: (body) => body.startsWith('JAVA PROFILE 1.0'),
  },
  {
    path: '/composer.json',
    severity: 'low',
    signatureName: 'Composer manifest JSON',
    matches: (body) => matchesManifestJson(body, ['require', 'require-dev', 'dependencies']),
  },
  {
    path: '/package.json',
    severity: 'low',
    signatureName: 'package.json manifest',
    matches: (body) => matchesManifestJson(body, ['dependencies', 'devDependencies', 'require']),
  },
  {
    path: '/wp-config.php.bak',
    severity: 'high',
    signatureName: 'PHP configuration source',
    matches: matchesPhpConfigBackup,
  },
  {
    path: '/config.php.bak',
    severity: 'high',
    signatureName: 'PHP configuration source',
    matches: matchesPhpConfigBackup,
  },
  {
    path: '/id_rsa',
    severity: 'high',
    signatureName: 'private key header',
    matches: (body) => body.includes('PRIVATE KEY'),
  },
  {
    path: '/.ssh/id_rsa',
    severity: 'high',
    signatureName: 'private key header',
    matches: (body) => body.includes('PRIVATE KEY'),
  },
];

function capList(items: readonly string[]): string {
  if (items.length <= MAX_LISTED_FINDINGS) {
    return items.join('; ');
  }
  const shown = items.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join('; ')}; +${String(items.length - MAX_LISTED_FINDINGS)} more`;
}

function capCommaList(items: readonly string[]): string {
  if (items.length <= MAX_LISTED_FINDINGS) {
    return items.join(', ');
  }
  const shown = items.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join(', ')}, +${String(items.length - MAX_LISTED_FINDINGS)} more`;
}

function highestSeverity(findings: readonly ExposedFinding[]): CheckSeverity {
  let highest: CheckSeverity = 'info';
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[highest]) {
      highest = finding.severity;
    }
  }
  return highest;
}

/** Probes common sensitive files, VCS metadata, backups, and diagnostics over HTTP with SPA-fallback filtering. */
export const exposedFilesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Exposed Sensitive Files & Backups',
  category: 'config',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const candidates = EXPOSED_FILE_SPECS.filter(
      (spec) => !isRouteIgnored(spec.path, ctx.ignoredRoutes),
    );
    if (candidates.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No sensitive file paths selected to probe.',
        evidence: 'All candidate sensitive file paths were excluded by --ignore-routes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const baselinePath = `/crashbuddy-probe-${randomBytes(6).toString('hex')}`;
    let baselineBody: string | undefined;

    try {
      throwIfAborted(ctx.signal, 'Exposed files check aborted.');
      const baselineRes = await probeHttp({
        baseUrl: req.localUrl,
        path: baselinePath,
        method: 'GET',
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      throwIfAborted(ctx.signal, 'Exposed files check aborted.');
      baselineBody = baselineRes.bodyText;
    } catch (error: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Failed to reach target server for baseline exposed-files probe.',
        evidence: `${sanitizeForTerminal(baselinePath)}: ${sanitizeForTerminal(detail)}`,
        fixHint: 'Verify the target server is reachable on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const findings: ExposedFinding[] = [];
    const probeErrors: string[] = [];

    for (const spec of candidates) {
      throwIfAborted(ctx.signal, 'Exposed files check aborted.');
      const safePath = sanitizeForTerminal(spec.path);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: spec.path,
          method: 'GET',
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Exposed files check aborted.');

        if (
          res.status === 200 &&
          res.bodyText !== baselineBody &&
          spec.matches(res.bodyText, res.bodyTruncated)
        ) {
          findings.push({
            path: safePath,
            status: res.status,
            severity: spec.severity,
            signatureName: sanitizeForTerminal(spec.signatureName),
          });
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${safePath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (findings.length > 0) {
      const evidenceItems = findings.map(
        (f) => `${f.path} (HTTP ${String(f.status)}, matched ${f.signatureName})`,
      );
      const affectedPaths = findings.map((f) => f.path);
      return {
        id: CHECK_ID,
        passed: false,
        severity: highestSeverity(findings),
        summary: `Detected ${String(findings.length)} exposed sensitive file(s) or diagnostic endpoint(s) over HTTP.`,
        evidence: capList(evidenceItems),
        affectedTarget: capCommaList(affectedPaths),
        fixHint:
          'Remove sensitive files, backups, and VCS directories from the web root, and configure your web server or framework (for example nginx, Apache, Express static middleware, or Django/Laravel public routing) to block dotfiles, .git, dumps, and internal diagnostics.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${String(probeErrors.length)} of ${String(candidates.length)} sensitive file path(s).`,
        evidence: capList(probeErrors),
        fixHint: 'Verify the target server is reachable and did not drop HTTP connections.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `No exposed sensitive files or backups detected across ${String(candidates.length)} probed paths.`,
      evidence: `Baseline fallback probe (${baselinePath}) and ${String(candidates.length)} candidate path(s) returned no exposed file signatures.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
