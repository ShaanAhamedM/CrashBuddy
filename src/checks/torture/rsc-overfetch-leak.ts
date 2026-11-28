import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { selectPublicPageRoutes } from '../browser/launcher.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'auth/rsc-overfetch-leak';
const MAX_PUBLIC_ROUTES = 12;
const MAX_FLIGHT_BODY_BYTES = 512 * 1024;
const FLIGHT_TIMEOUT_MS = 5_000;

export const SENSITIVE_RSC_FIELD_NAMES: ReadonlySet<string> = new Set([
  'passwordHash',
  'password_hash',
  'hashedPassword',
  'hashed_password',
  'passwordSalt',
  'password_salt',
  'salt',
  'refreshToken',
  'refresh_token',
  'resetToken',
  'reset_token',
  'secretKey',
  'secret_key',
  'privateKey',
  'private_key',
  'stripeCustomerId',
  'stripe_customer_id',
  'ssn',
  'taxId',
  'tax_id',
  'internalNotes',
  'internal_notes',
  'bankAccountNumber',
  'bank_account_number',
  'creditCardNumber',
  'credit_card_number',
]);

const FLIGHT_SLOT_REF_RE = /^\$(?:@|L|[a-f0-9]{1,6}$)/i;
const FLIGHT_SENTINELS = new Set(['$undefined', '$Infinity', '$-Infinity', '$NaN', '$D']);
const NEXT_FLIGHT_PUSH_MARKER = '__next_f.push(';

function isNonEmptySensitiveValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || FLIGHT_SENTINELS.has(trimmed) || FLIGHT_SLOT_REF_RE.test(trimmed)) {
      return false;
    }
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === 'object') {
    return Object.keys(value).length > 0;
  }
  return false;
}

function collectSensitiveKeysFromJsonValue(
  value: unknown,
  foundKeys: Set<string>,
  visited: Set<unknown> = new Set(),
): void {
  if (typeof value !== 'object' || value === null || visited.has(value)) {
    return;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectSensitiveKeysFromJsonValue(item, foundKeys, visited);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_RSC_FIELD_NAMES.has(key) && isNonEmptySensitiveValue(entry)) {
      foundKeys.add(key);
    }
    if (typeof entry === 'object' && entry !== null) {
      collectSensitiveKeysFromJsonValue(entry, foundKeys, visited);
    }
  }
}

function findMatchingJsonEnd(text: string, startIdx: number): number {
  const openChar = text[startIdx];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === openChar) {
      depth += 1;
      continue;
    }
    if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

function tryParseJsonSafe(
  raw: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (jsonErr: unknown) {
    if (jsonErr instanceof SyntaxError) {
      return { ok: false };
    }
    throw jsonErr;
  }
}

function scanJsonFragmentsInText(text: string, foundKeys: Set<string>): void {
  let cursor = 0;
  while (cursor < text.length) {
    const braceIdx = text.indexOf('{', cursor);
    const bracketIdx = text.indexOf('[', cursor);
    if (braceIdx < 0 && bracketIdx < 0) {
      break;
    }

    const startIdx =
      braceIdx >= 0 && bracketIdx >= 0
        ? Math.min(braceIdx, bracketIdx)
        : Math.max(braceIdx, bracketIdx);
    const endIdx = findMatchingJsonEnd(text, startIdx);
    if (endIdx < 0) {
      // Unclosed outer container (e.g., payload hit 512 KB cap): advance by 1 so intact
      // inner `{...}` objects are still parsed cleanly.
      cursor = startIdx + 1;
      continue;
    }

    const parsed = tryParseJsonSafe(text.slice(startIdx, endIdx + 1));
    if (parsed.ok) {
      collectSensitiveKeysFromJsonValue(parsed.value, foundKeys);
      cursor = endIdx + 1;
    } else {
      cursor = startIdx + 1;
    }
  }
}

/**
 * Extracts sensitive backend field names serialized inside Next.js React Server Component
 * Flight wire payloads (`text/x-component`). Never returns field values.
 */
export function extractSensitiveFlightFieldsFromFlight(flightPayload: string): readonly string[] {
  const foundKeys = new Set<string>();
  for (const rawLine of flightPayload.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }
    scanJsonFragmentsInText(line, foundKeys);
  }
  return Array.from(foundKeys).sort();
}

/**
 * Extracts `self.__next_f.push(...)` Flight chunks embedded inside SSR HTML and scans them
 * for leaked sensitive backend field names. Never returns field values.
 */
export function extractSensitiveFlightFieldsFromHtml(html: string): readonly string[] {
  const foundKeys = new Set<string>();
  const textChunks: string[] = [];
  let searchFrom = 0;

  for (;;) {
    const markerIdx = html.indexOf(NEXT_FLIGHT_PUSH_MARKER, searchFrom);
    if (markerIdx < 0) {
      break;
    }

    const argStart = markerIdx + NEXT_FLIGHT_PUSH_MARKER.length;
    const trimmedStart = html.slice(argStart).search(/\S/);
    if (trimmedStart < 0) {
      break;
    }

    const containerIdx = argStart + trimmedStart;
    if (html[containerIdx] !== '[') {
      searchFrom = containerIdx + 1;
      continue;
    }

    const endIdx = findMatchingJsonEnd(html, containerIdx);
    if (endIdx < 0) {
      searchFrom = containerIdx + 1;
      continue;
    }

    const parsedTuple = tryParseJsonSafe(html.slice(containerIdx, endIdx + 1));
    if (parsedTuple.ok && Array.isArray(parsedTuple.value)) {
      for (const item of parsedTuple.value) {
        if (typeof item === 'string') {
          textChunks.push(item);
          for (const key of extractSensitiveFlightFieldsFromFlight(item)) {
            foundKeys.add(key);
          }
        } else if (typeof item === 'object' && item !== null) {
          collectSensitiveKeysFromJsonValue(item, foundKeys);
        }
      }
      searchFrom = endIdx + 1;
    } else {
      searchFrom = containerIdx + 1;
    }
  }

  if (textChunks.length > 1) {
    for (const key of extractSensitiveFlightFieldsFromFlight(textChunks.join(''))) {
      foundKeys.add(key);
    }
  }

  return Array.from(foundKeys).sort();
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Audits Next.js HTML `__next_f` Flight chunks and `RSC: 1` `text/x-component` responses across
 * public pages for serialized backend-only fields (without ever storing or displaying values).
 */
export const rscOverfetchLeakCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'RSC Flight Wire Over-Fetch Leak',
  category: 'auth',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, MAX_PUBLIC_ROUTES);
    const leaksByRoute: Array<{ readonly route: string; readonly keys: readonly string[] }> = [];
    const probeErrors: string[] = [];

    for (const route of routes) {
      if (isSignalAborted(ctx.signal)) {
        throw new Error('RSC over-fetch check aborted by caller signal.');
      }

      const safeRoute = sanitizeForTerminal(route);
      const routeLeakedKeys = new Set<string>();

      try {
        const htmlRes = await probeHttp({
          baseUrl: req.localUrl,
          path: route,
          method: 'GET',
          timeoutMs: FLIGHT_TIMEOUT_MS,
          maxBodyBytes: MAX_FLIGHT_BODY_BYTES,
        });
        for (const key of extractSensitiveFlightFieldsFromHtml(htmlRes.bodyText)) {
          routeLeakedKeys.add(key);
        }
      } catch (htmlErr: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw htmlErr;
        }
        const detail = htmlErr instanceof Error ? htmlErr.message : String(htmlErr);
        probeErrors.push(`GET ${safeRoute} (HTML): ${sanitizeForTerminal(detail)}`);
      }

      try {
        const rscRes = await probeHttp({
          baseUrl: req.localUrl,
          path: route,
          method: 'GET',
          headers: { RSC: '1' },
          timeoutMs: FLIGHT_TIMEOUT_MS,
          maxBodyBytes: MAX_FLIGHT_BODY_BYTES,
        });
        for (const key of extractSensitiveFlightFieldsFromFlight(rscRes.bodyText)) {
          routeLeakedKeys.add(key);
        }
      } catch (rscErr: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw rscErr;
        }
        const detail = rscErr instanceof Error ? rscErr.message : String(rscErr);
        probeErrors.push(`GET ${safeRoute} (RSC: 1): ${sanitizeForTerminal(detail)}`);
      }

      if (routeLeakedKeys.size > 0) {
        leaksByRoute.push({
          route: safeRoute,
          keys: Array.from(routeLeakedKeys).sort(),
        });
      }
    }

    if (leaksByRoute.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Sensitive backend field(s) serialized into RSC client Flight stream on ${leaksByRoute.length} page(s).`,
        evidence: leaksByRoute
          .map(
            (item) =>
              `${item.route} leaked sensitive RSC Flight field(s): ${item.keys.join(', ')}`,
          )
          .join('; '),
        affectedTarget: leaksByRoute.map((item) => item.route).join(', '),
        fixHint:
          'Never pass raw database records directly from Server Components to Client Components (`"use client"`); map strictly typed public DTOs containing only fields the UI renders.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0 && probeErrors.length >= routes.length * 2) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `RSC Flight leak check failed to inspect any of ${routes.length} public page(s).`,
        evidence: probeErrors.slice(0, 6).join('; '),
        fixHint: 'Ensure public routes respond cleanly to standard GET and RSC: 1 requests.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Audited ${routes.length} public page(s) (HTML Flight + RSC: 1) with zero sensitive backend fields exposed.`,
      evidence: `Clean routes: ${routes.map(sanitizeForTerminal).join(', ')}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
