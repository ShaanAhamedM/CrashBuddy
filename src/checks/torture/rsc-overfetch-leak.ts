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

// React Flight protocol chunk references (`$1f`, `$L1`, `$@2a`, `$F3`, `$Sreact.fragment`, etc.)
// Strictly anchored to hex chunk IDs or `$S` symbols so real secrets like `$LiveSecretKey` are never skipped.
const FLIGHT_SLOT_REF_RE = /^\$(?:[@LFQWBKhirac]?[a-f0-9]{1,8}|S[a-zA-Z0-9._-]+)$/i;
const FLIGHT_DATE_SENTINEL_RE = /^\$D\d{4}-\d{2}-\d{2}/;
const FLIGHT_SENTINELS = new Set(['$undefined', '$Infinity', '$-Infinity', '$NaN', '$D']);
// RSC Flight JSON model rows always begin with `<hex-row-id>:` immediately followed by `[` or `{`.
// Module rows (`1:I[...]`), preload hints (`2:HL[...]`), text chunks (`3:T...`), and plain JS/HTML do not match.
const FLIGHT_MODEL_ROW_RE = /^[0-9a-f]+:([[{][\s\S]*)$/i;
const SCRIPT_TAG_RE = /<script\b([^>]*)>([\s\S]*?)(?:<\/script\s*>|$)/gi;
const SCRIPT_SRC_ATTR_RE = /\bsrc\s*=/i;
const NEXT_FLIGHT_PUSH_RE =
  /(?:__next_f\s*\.\s*push|__next_f\s*\|\|\s*\[\s*\]\s*\)\s*\.\s*push)\s*\(/g;

function isNonEmptySensitiveValue(value: unknown, visited: Set<unknown> = new Set()): boolean {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return false;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (
      trimmed === '' ||
      FLIGHT_SENTINELS.has(trimmed) ||
      FLIGHT_DATE_SENTINEL_RE.test(trimmed) ||
      FLIGHT_SLOT_REF_RE.test(trimmed)
    ) {
      return false;
    }
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) && value !== 0;
  }
  if (typeof value === 'object') {
    if (visited.has(value)) {
      return false;
    }
    visited.add(value);
    if (Array.isArray(value)) {
      return value.some((item) => isNonEmptySensitiveValue(item, visited));
    }
    return Object.values(value).some((entry) => isNonEmptySensitiveValue(entry, visited));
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

function findMatchingContainerEnd(text: string, startIdx: number, allowSingleQuotes: boolean): number {
  const openChar = text[startIdx];
  const closeChar = openChar === '{' ? '}' : ']';
  let depth = 0;
  let quoteChar: '"' | "'" | undefined;
  let escaped = false;

  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quoteChar !== undefined) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quoteChar) {
        quoteChar = undefined;
      }
      continue;
    }

    if (ch === '"' || (allowSingleQuotes && ch === "'")) {
      quoteChar = ch;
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

function decodeJsStringLiteral(
  raw: string,
  startIdx: number,
): { readonly value: string; readonly endIdx: number } | undefined {
  const quote = raw[startIdx];
  if (quote !== '"' && quote !== "'") {
    return undefined;
  }

  let out = '';
  let i = startIdx + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === quote) {
      return { value: out, endIdx: i };
    }
    if (ch !== '\\') {
      out += ch;
      i += 1;
      continue;
    }

    const esc = raw[i + 1];
    if (esc === undefined) {
      return undefined;
    }
    switch (esc) {
      case 'n':
        out += '\n';
        i += 2;
        break;
      case 'r':
        out += '\r';
        i += 2;
        break;
      case 't':
        out += '\t';
        i += 2;
        break;
      case 'b':
        out += '\b';
        i += 2;
        break;
      case 'f':
        out += '\f';
        i += 2;
        break;
      case 'v':
        out += '\v';
        i += 2;
        break;
      case '\\':
      case '"':
      case "'":
      case '/':
        out += esc;
        i += 2;
        break;
      case '0':
        out += '\0';
        i += 2;
        break;
      case '\n':
        i += 2;
        break;
      case '\r':
        i += raw[i + 2] === '\n' ? 3 : 2;
        break;
      case 'x': {
        const hex = raw.slice(i + 2, i + 4);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
          return undefined;
        }
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 4;
        break;
      }
      case 'u': {
        if (raw[i + 2] === '{') {
          const closeBrace = raw.indexOf('}', i + 3);
          if (closeBrace < 0) {
            return undefined;
          }
          const hex = raw.slice(i + 3, closeBrace);
          if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            return undefined;
          }
          const codePoint = Number.parseInt(hex, 16);
          if (codePoint > 0x10ffff) {
            return undefined;
          }
          out += String.fromCodePoint(codePoint);
          i = closeBrace + 1;
        } else {
          const hex = raw.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
            return undefined;
          }
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 6;
        }
        break;
      }
      default:
        out += esc;
        i += 2;
        break;
    }
  }

  return undefined;
}

function parseFlightPushTuple(rawTuple: string): readonly unknown[] | undefined {
  const jsonParsed = tryParseJsonSafe(rawTuple);
  if (jsonParsed.ok && Array.isArray(jsonParsed.value)) {
    return jsonParsed.value;
  }

  // Fallback for valid JS string literals inside __next_f.push([1, '...']) that use single quotes
  // or JS-only escape sequences like `\'` or `\x22` rejected by strict JSON.parse.
  if (!rawTuple.startsWith('[') || !rawTuple.endsWith(']')) {
    return undefined;
  }

  const inner = rawTuple.slice(1, -1);
  const items: unknown[] = [];
  let cursor = 0;

  while (cursor < inner.length) {
    while (cursor < inner.length && /\s|,/.test(inner[cursor] ?? '')) {
      cursor += 1;
    }
    if (cursor >= inner.length) {
      break;
    }

    const ch = inner[cursor];
    if (ch === '"' || ch === "'") {
      const decoded = decodeJsStringLiteral(inner, cursor);
      if (decoded === undefined) {
        return undefined;
      }
      items.push(decoded.value);
      cursor = decoded.endIdx + 1;
      continue;
    }

    if (ch === '{' || ch === '[') {
      const endIdx = findMatchingContainerEnd(inner, cursor, false);
      if (endIdx < 0) {
        return undefined;
      }
      const parsed = tryParseJsonSafe(inner.slice(cursor, endIdx + 1));
      if (parsed.ok) {
        items.push(parsed.value);
      }
      cursor = endIdx + 1;
      continue;
    }

    const numMatch = /^\d+/.exec(inner.slice(cursor));
    if (numMatch !== null) {
      items.push(Number.parseInt(numMatch[0], 10));
      cursor += numMatch[0].length;
      continue;
    }

    return undefined;
  }

  return items.length > 0 ? items : undefined;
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
    const endIdx = findMatchingContainerEnd(text, startIdx, false);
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
 * Flight wire payloads (`text/x-component`). Strictly requires `<hex-row-id>:` JSON model
 * rows so plain JS code, HTML, and Flight text (`T`) / import (`I`) rows never false-positive.
 * Never returns field values.
 */
export function extractSensitiveFlightFieldsFromFlight(flightPayload: string): readonly string[] {
  const foundKeys = new Set<string>();
  for (const rawLine of flightPayload.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '') {
      continue;
    }
    const rowMatch = FLIGHT_MODEL_ROW_RE.exec(line);
    if (rowMatch === null || rowMatch[1] === undefined) {
      continue;
    }
    scanJsonFragmentsInText(rowMatch[1], foundKeys);
  }
  return Array.from(foundKeys).sort();
}

function extractFlightPushesFromScriptBody(
  scriptBody: string,
  textChunks: string[],
  foundKeys: Set<string>,
): void {
  NEXT_FLIGHT_PUSH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = NEXT_FLIGHT_PUSH_RE.exec(scriptBody)) !== null) {
    const argStart = match.index + match[0].length;
    const trimmedStart = scriptBody.slice(argStart).search(/\S/);
    if (trimmedStart < 0) {
      break;
    }

    const containerIdx = argStart + trimmedStart;
    if (scriptBody[containerIdx] !== '[') {
      continue;
    }

    const endIdx = findMatchingContainerEnd(scriptBody, containerIdx, true);
    if (endIdx < 0) {
      continue;
    }

    const parsedTuple = parseFlightPushTuple(scriptBody.slice(containerIdx, endIdx + 1));
    if (parsedTuple === undefined) {
      continue;
    }

    for (const item of parsedTuple) {
      if (typeof item === 'string') {
        textChunks.push(item);
        for (const key of extractSensitiveFlightFieldsFromFlight(item)) {
          foundKeys.add(key);
        }
      } else if (typeof item === 'object' && item !== null) {
        collectSensitiveKeysFromJsonValue(item, foundKeys);
      }
    }

    NEXT_FLIGHT_PUSH_RE.lastIndex = endIdx + 1;
  }
}

/**
 * Extracts `self.__next_f.push(...)` Flight chunks embedded inside SSR HTML `<script>` blocks
 * and scans them for leaked sensitive backend field names. Never returns field values.
 */
export function extractSensitiveFlightFieldsFromHtml(html: string): readonly string[] {
  const foundKeys = new Set<string>();
  const textChunks: string[] = [];

  SCRIPT_TAG_RE.lastIndex = 0;
  let scriptMatch: RegExpExecArray | null;
  while ((scriptMatch = SCRIPT_TAG_RE.exec(html)) !== null) {
    const attrs = scriptMatch[1] ?? '';
    const body = scriptMatch[2] ?? '';
    if (body.trim() === '' || SCRIPT_SRC_ATTR_RE.test(attrs)) {
      continue;
    }
    if (!body.includes('__next_f')) {
      continue;
    }
    extractFlightPushesFromScriptBody(body, textChunks, foundKeys);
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
  requiresServer: true,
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
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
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
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        const contentType = (rscRes.headers['content-type'] ?? '').toLowerCase();
        if (contentType === '' || contentType.includes('text/x-component')) {
          for (const key of extractSensitiveFlightFieldsFromFlight(rscRes.bodyText)) {
            routeLeakedKeys.add(key);
          }
        } else if (contentType.includes('text/html')) {
          for (const key of extractSensitiveFlightFieldsFromHtml(rscRes.bodyText)) {
            routeLeakedKeys.add(key);
          }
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
      evidence: [
        `Clean routes: ${routes.map(sanitizeForTerminal).join(', ')}`,
        ...(probeErrors.length > 0
          ? [`Partial probe errors: ${probeErrors.slice(0, 4).join('; ')}`]
          : []),
      ].join(' | '),
      durationMs: elapsedMs(startedAt),
    };
  },
};
