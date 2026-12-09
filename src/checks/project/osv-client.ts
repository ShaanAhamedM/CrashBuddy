import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { InstalledPackage } from './dependency-versions.js';

/** Public vulnerability database run by Google (https://osv.dev). */
export const OSV_BASE_URL = 'https://api.osv.dev';

const BATCH_SIZE = 500;
const MAX_DETAIL_LOOKUPS = 40;
const DETAILS_PER_PACKAGE = 3;
const REQUEST_TIMEOUT_MS = 15_000;

export type VulnSeverity = 'high' | 'medium' | 'low';

export interface PackageVulnerability {
  readonly package: InstalledPackage;
  readonly ids: readonly string[];
  readonly severity: VulnSeverity;
  /** Short summary of the worst-known vulnerability, safe to print. */
  readonly summary: string;
}

export interface OsvOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
}

export type OsvOutcome =
  | { readonly ok: true; readonly vulnerable: readonly PackageVulnerability[] }
  | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function withTimeout(signal: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

async function postJson(
  url: string,
  body: unknown,
  options: OsvOptions,
): Promise<Record<string, unknown>> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: withTimeout(options.signal),
  });
  if (!response.ok) {
    throw new Error(`the vulnerability database answered ${String(response.status)}`);
  }
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) {
    throw new Error('the vulnerability database sent an unexpected answer');
  }
  return parsed;
}

async function getJson(url: string, options: OsvOptions): Promise<Record<string, unknown>> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(url, { signal: withTimeout(options.signal) });
  if (!response.ok) {
    throw new Error(`the vulnerability database answered ${String(response.status)}`);
  }
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) {
    throw new Error('the vulnerability database sent an unexpected answer');
  }
  return parsed;
}

function severityOf(detail: Record<string, unknown>): VulnSeverity {
  const specific = detail['database_specific'];
  const label = isRecord(specific) ? specific['severity'] : undefined;
  const text = typeof label === 'string' ? label.toUpperCase() : '';
  // Critical is reported as high on purpose: a known-vulnerable version is a reason to update, but
  // whether the weak code is reachable from your app is not something a lookup can know.
  if (text === 'CRITICAL' || text === 'HIGH') {
    return 'high';
  }
  if (text === 'LOW') {
    return 'low';
  }
  return 'medium';
}

const RANK: Record<VulnSeverity, number> = { low: 0, medium: 1, high: 2 };

function summaryOf(detail: Record<string, unknown>): string {
  const summary = detail['summary'];
  return typeof summary === 'string' ? sanitizeForTerminal(summary).slice(0, 100) : '';
}

/**
 * Asks OSV which installed package versions have known vulnerabilities. Only package names and
 * versions are sent: never file paths, code or anything else about the project.
 */
export async function lookupVulnerabilities(
  packages: readonly InstalledPackage[],
  options: OsvOptions = {},
): Promise<OsvOutcome> {
  const base = (options.baseUrl ?? OSV_BASE_URL).replace(/\/+$/, '');
  const idsByPackage = new Map<InstalledPackage, string[]>();
  try {
    for (let start = 0; start < packages.length; start += BATCH_SIZE) {
      const chunk = packages.slice(start, start + BATCH_SIZE);
      const answer = await postJson(
        `${base}/v1/querybatch`,
        {
          queries: chunk.map((item) => ({
            package: { name: item.name, ecosystem: item.ecosystem },
            version: item.version,
          })),
        },
        options,
      );
      const results = answer['results'];
      if (!Array.isArray(results)) {
        throw new Error('the vulnerability database sent an unexpected answer');
      }
      chunk.forEach((item, index) => {
        const entry: unknown = results[index];
        const vulns = isRecord(entry) ? entry['vulns'] : undefined;
        if (!Array.isArray(vulns)) {
          return;
        }
        const ids = vulns
          .map((vuln): unknown => (isRecord(vuln) ? vuln['id'] : undefined))
          .filter((id): id is string => typeof id === 'string' && /^[\w.:-]{3,60}$/.test(id));
        if (ids.length > 0) {
          idsByPackage.set(item, ids);
        }
      });
    }

    const details = new Map<string, Record<string, unknown>>();
    // A few advisories per package, so one package with dozens cannot use up the whole budget.
    // The severity shown is the worst of the ones looked at.
    const wanted = Array.from(
      new Set(
        Array.from(idsByPackage.values()).flatMap((ids) => ids.slice(0, DETAILS_PER_PACKAGE)),
      ),
    ).slice(0, MAX_DETAIL_LOOKUPS);
    for (const id of wanted) {
      try {
        details.set(id, await getJson(`${base}/v1/vulns/${encodeURIComponent(id)}`, options));
      } catch (error: unknown) {
        if (options.signal?.aborted === true) {
          throw error;
        }
        // One missing detail only means we cannot rank that one; it is still reported.
      }
    }

    const vulnerable: PackageVulnerability[] = [];
    for (const [item, ids] of idsByPackage) {
      let severity: VulnSeverity = 'medium';
      let worst = -1;
      let summary = '';
      for (const id of ids) {
        const detail = details.get(id);
        if (detail === undefined) {
          continue;
        }
        const level = severityOf(detail);
        if (RANK[level] > worst) {
          worst = RANK[level];
          severity = level;
          summary = summaryOf(detail);
        }
      }
      vulnerable.push({ package: item, ids, severity, summary });
    }
    return { ok: true, vulnerable };
  } catch (error: unknown) {
    if (options.signal?.aborted === true) {
      throw error;
    }
    const reason =
      error instanceof Error && /answered|unexpected/.test(error.message)
        ? error.message
        : 'the vulnerability database could not be reached';
    return { ok: false, reason };
  }
}
