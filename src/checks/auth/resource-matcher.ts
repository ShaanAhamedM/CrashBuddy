import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { compareOrdinal } from '../../discovery/fs-utils.js';

const PREFERRED_COLLECTION_KEYS = ['data', 'items', 'results', 'records'] as const;
const WRAPPER_OBJECT_KEYS = [
  'data',
  'item',
  'record',
  'result',
  'order',
  'resource',
  'invoice',
  'user',
  'account',
  'profile',
  'customer',
  'document',
  'payment',
  'subscription',
  'ticket',
  'message',
] as const;
const WRAPPER_OBJECT_KEY_SET = new Set<string>(WRAPPER_OBJECT_KEYS);
const IDENTIFIER_KEYS = ['id', '_id', 'uuid', 'slug'] as const;
const OWNERSHIP_HINT_KEYS = new Set([
  'userid',
  'ownerid',
  'accountid',
  'customerid',
  'authorid',
  'createdby',
  'owner',
  'email',
  'memberid',
  'tenantid',
  'orgid',
  'organizationid',
]);
const NON_RESOURCE_NESTED_KEYS = new Set([
  'pagination',
  'meta',
  'metadata',
  'links',
  'pageinfo',
  'paging',
  'limits',
  'capabilities',
  'features',
  'flags',
  'config',
  'settings',
  'permissions',
  'error',
  'errors',
  'debug',
  'headers',
  'timing',
  'stats',
]);
const ERROR_ONLY_KEYS = new Set(['error', 'errors', 'message', 'status', 'statuscode', 'ok', 'success']);
const EMPTY_COLLECTION_META_KEYS = new Set([
  'data',
  'items',
  'results',
  'records',
  'total',
  'count',
  'page',
  'limit',
  'offset',
  'hasmore',
  'nextcursor',
  'meta',
  'pagination',
  'cursor',
]);
const VOLATILE_KEYS = new Set([
  'requestedby',
  'requestid',
  'reqid',
  'xrequestid',
  'traceid',
  'spanid',
  'correlationid',
  'timestamp',
  'servertime',
  'fetchedat',
  'generatedat',
  'servedat',
  'now',
  'date',
  'took',
  'durationms',
  'elapsedms',
  'latencyms',
  'responsetime',
  'nonce',
  'csrf',
  'csrftoken',
  'etag',
  'viewer',
  'currentuser',
  'actor',
  'requester',
]);

// Disallow '/', '\', '?', '#', whitespace; control chars, '.' / '..' / encoded traversal rejected separately.
const SAFE_ID_CHARS_RE = /^[^/\\?#\s]{1,128}$/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const HTML_DOC_TAG_RE = /<(?:!doctype\s+html|html)\b/i;
const HTML_AUTH_GATE_RE =
  /<input[^>]+type=["']?password\b|\b(?:sign\s*in|log\s*in|unauthorized|forbidden|access\s+denied)\b/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function isHtmlAuthGateDocument(trimmed: string): boolean {
  return (
    trimmed.startsWith('<') &&
    HTML_DOC_TAG_RE.test(trimmed.slice(0, 512)) &&
    HTML_AUTH_GATE_RE.test(trimmed)
  );
}

export interface AutoDiscoveredItem {
  readonly id: string;
  readonly hasOwnershipHint: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const parsed: unknown = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch (parseError: unknown) {
    if (parseError instanceof SyntaxError) {
      return { ok: false };
    }
    throw new Error('Unexpected failure while parsing HTTP response JSON.', { cause: parseError });
  }
}

function isSafeStringId(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed === '.' || trimmed === '..' || hasControlChar(trimmed)) {
    return false;
  }
  if (!SAFE_ID_CHARS_RE.test(trimmed)) {
    return false;
  }
  return !ENCODED_TRAVERSAL_RE.test(trimmed);
}

function isScalarIdentifier(value: unknown): value is string | number {
  if (typeof value === 'string') {
    return isSafeStringId(value.trim());
  }
  return typeof value === 'number' && Number.isFinite(value);
}

function findCollectionArray(parsed: unknown): readonly unknown[] | undefined {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!isPlainObject(parsed)) {
    return undefined;
  }

  for (const key of PREFERRED_COLLECTION_KEYS) {
    const candidate = parsed[key];
    if (Array.isArray(candidate)) {
      return candidate;
    }
  }

  for (const candidate of Object.values(parsed)) {
    if (Array.isArray(candidate) && candidate.some(isPlainObject)) {
      return candidate;
    }
  }

  return undefined;
}

function objectHasOwnershipHint(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => OWNERSHIP_HINT_KEYS.has(key.toLowerCase()));
}

/**
 * Extracts up to `maxIds` candidate item descriptors (ID + ownership hint) from a JSON list response.
 */
export function extractAutoDiscoveredItems(
  jsonText: string,
  paramName: string,
  maxIds = 3,
): readonly AutoDiscoveredItem[] {
  if (maxIds <= 0) {
    return [];
  }

  const parsed = tryParseJson(jsonText);
  if (!parsed.ok) {
    return [];
  }

  const items = findCollectionArray(parsed.value);
  if (items === undefined || items.length === 0) {
    return [];
  }

  const candidateKeys = Array.from(new Set([paramName, ...IDENTIFIER_KEYS]));
  const discovered: AutoDiscoveredItem[] = [];
  const seen = new Set<string>();

  for (const item of items) {
    if (!isPlainObject(item)) {
      continue;
    }
    for (const key of candidateKeys) {
      const rawId = item[key];
      if (!isScalarIdentifier(rawId)) {
        continue;
      }
      const normalized = String(rawId).trim();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        discovered.push({
          id: normalized,
          hasOwnershipHint: objectHasOwnershipHint(item),
        });
      }
      break;
    }
    if (discovered.length >= maxIds) {
      break;
    }
  }

  return discovered;
}

/**
 * Extracts up to `maxIds` candidate item identifiers from a JSON list response for generic auto-ID probing.
 */
export function extractAutoDiscoveredIds(
  jsonText: string,
  paramName: string,
  maxIds = 3,
): readonly string[] {
  return extractAutoDiscoveredItems(jsonText, paramName, maxIds).map((item) => item.id);
}

function isEmptyWrapperObject(record: Record<string, unknown>): boolean {
  const keys = Object.keys(record);
  if (keys.length === 0) {
    return true;
  }

  if (keys.every((k) => ERROR_ONLY_KEYS.has(k.toLowerCase()))) {
    return true;
  }

  if (!keys.every((k) => EMPTY_COLLECTION_META_KEYS.has(k.toLowerCase()))) {
    return false;
  }

  for (const key of PREFERRED_COLLECTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const val = record[key];
      if (val === null || val === undefined || (Array.isArray(val) && val.length === 0)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Returns true when an HTTP response is a 2xx response containing a non-empty private resource payload.
 * Rejects empty JSON wrappers, error-only objects, and soft-200 HTML login/auth-gate pages.
 */
export function isMeaningfulOwnedResource(status: number, bodyText: string): boolean {
  if (status < 200 || status >= 300) {
    return false;
  }

  const trimmed = bodyText.trim();
  if (trimmed.length === 0) {
    return false;
  }

  const parsed = tryParseJson(trimmed);
  if (!parsed.ok) {
    if (isHtmlAuthGateDocument(trimmed)) {
      return false;
    }
    return trimmed.length >= 16;
  }

  if (Array.isArray(parsed.value)) {
    return parsed.value.length > 0;
  }
  if (!isPlainObject(parsed.value)) {
    return false;
  }

  return !isEmptyWrapperObject(parsed.value);
}

function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  if (!isPlainObject(value)) {
    return JSON.stringify(value);
  }

  const sortedKeys = Object.keys(value).sort(compareOrdinal);
  const serializedEntries = sortedKeys
    .filter((key) => value[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`);
  return `{${serializedEntries.join(',')}}`;
}

function stripVolatileKeysRecursive(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripVolatileKeysRecursive(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const retained: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    if (!VOLATILE_KEYS.has(key.toLowerCase())) {
      Object.defineProperty(retained, key, {
        value: stripVolatileKeysRecursive(val, depth + 1),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return depth > 0 || Object.keys(retained).length > 0 ? retained : value;
}

function stripVolatileObject(record: Record<string, unknown>): Record<string, unknown> {
  const stripped = stripVolatileKeysRecursive(record);
  return isPlainObject(stripped) ? stripped : record;
}

/**
 * Returns true when two HTTP response bodies are structurally equivalent after ignoring
 * volatile request metadata fields such as `timestamp`, `requestId`, and `serverTime`.
 */
export function areEquivalentResponses(bodyA: string, bodyB: string): boolean {
  const trimmedA = bodyA.trim();
  const trimmedB = bodyB.trim();
  if (trimmedA === trimmedB) {
    return true;
  }

  const parsedA = tryParseJson(trimmedA);
  const parsedB = tryParseJson(trimmedB);
  if (!parsedA.ok || !parsedB.ok) {
    return false;
  }

  const normA = stripVolatileKeysRecursive(parsedA.value);
  const normB = stripVolatileKeysRecursive(parsedB.value);
  return canonicalizeJson(normA) === canonicalizeJson(normB);
}

function formatKeyList(keys: readonly string[], limit = 6): string {
  const safeKeys = keys.slice(0, limit).map((k) => sanitizeForTerminal(k));
  const suffix = keys.length > limit ? `, +${String(keys.length - limit)} more` : '';
  return `${safeKeys.join(', ')}${suffix}`;
}

function objectLooksLikeResource(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((key) => {
    const lower = key.toLowerCase();
    return (
      IDENTIFIER_KEYS.some((idKey) => idKey === lower && isScalarIdentifier(record[key])) ||
      OWNERSHIP_HINT_KEYS.has(lower)
    );
  });
}

function unwrapPrimaryResourceObject(record: Record<string, unknown>): Record<string, unknown> {
  for (const wrapperKey of WRAPPER_OBJECT_KEYS) {
    const candidate = record[wrapperKey];
    if (isPlainObject(candidate) && Object.keys(candidate).length > 0) {
      return candidate;
    }
  }

  for (const [key, val] of Object.entries(record)) {
    if (
      !NON_RESOURCE_NESTED_KEYS.has(key.toLowerCase()) &&
      isPlainObject(val) &&
      IDENTIFIER_KEYS.some((idKey) => isScalarIdentifier(val[idKey]))
    ) {
      return val;
    }
  }

  return record;
}

export type ResourceLeakComparison =
  | { readonly leaked: true; readonly structuralProof: string }
  | { readonly leaked: false };

/**
 * Compares userA's accessible resource body against a challenger response without ever exposing payload values.
 */
export function compareOwnedResourceLeak(
  userABody: string,
  challengerBody: string,
): ResourceLeakComparison {
  const parsedA = tryParseJson(userABody.trim());
  const parsedB = tryParseJson(challengerBody.trim());

  if (!parsedA.ok && !parsedB.ok) {
    const trimmedA = userABody.trim();
    const trimmedB = challengerBody.trim();
    if (
      trimmedA.length >= 16 &&
      !isHtmlAuthGateDocument(trimmedA) &&
      trimmedA === trimmedB
    ) {
      return {
        leaked: true,
        structuralProof: `identical non-JSON payload (${String(trimmedA.length)} chars)`,
      };
    }
    return { leaked: false };
  }

  if (!parsedA.ok || !parsedB.ok) {
    return { leaked: false };
  }

  if (Array.isArray(parsedA.value) && Array.isArray(parsedB.value)) {
    const normArrA = stripVolatileKeysRecursive(parsedA.value);
    const normArrB = stripVolatileKeysRecursive(parsedB.value);
    if (
      parsedA.value.length > 0 &&
      canonicalizeJson(normArrA) === canonicalizeJson(normArrB)
    ) {
      return {
        leaked: true,
        structuralProof: `identical JSON array (${String(parsedA.value.length)} item(s))`,
      };
    }
    return { leaked: false };
  }

  if (!isPlainObject(parsedA.value) || !isPlainObject(parsedB.value)) {
    return { leaked: false };
  }

  const normA = stripVolatileObject(parsedA.value);
  const normB = stripVolatileObject(parsedB.value);
  const keysA = Object.keys(normA);

  if (keysA.length > 0 && canonicalizeJson(normA) === canonicalizeJson(normB)) {
    return {
      leaked: true,
      structuralProof: `identical JSON resource (${String(keysA.length)} key(s): ${formatKeyList(keysA)})`,
    };
  }

  // Only treat an identical nested object as an IDOR when it is NOT shared envelope metadata
  // (e.g. pagination/meta/links/features) and looks like an actual resource object.
  for (const key of keysA) {
    const lowerKey = key.toLowerCase();
    if (NON_RESOURCE_NESTED_KEYS.has(lowerKey)) {
      continue;
    }
    const childA = normA[key];
    const childB = normB[key];
    if (
      isPlainObject(childA) &&
      isPlainObject(childB) &&
      !isEmptyWrapperObject(childA) &&
      Object.keys(childA).length >= 2 &&
      (WRAPPER_OBJECT_KEY_SET.has(lowerKey) || objectLooksLikeResource(childA)) &&
      canonicalizeJson(childA) === canonicalizeJson(childB)
    ) {
      const childKeys = Object.keys(childA);
      return {
        leaked: true,
        structuralProof: `identical nested "${sanitizeForTerminal(key)}" object (${String(childKeys.length)} key(s): ${formatKeyList(childKeys)})`,
      };
    }
  }

  const objA = unwrapPrimaryResourceObject(normA);
  const objB = unwrapPrimaryResourceObject(normB);

  for (const idKey of IDENTIFIER_KEYS) {
    const idA = objA[idKey];
    const idB = objB[idKey];
    if (!isScalarIdentifier(idA) || !isScalarIdentifier(idB) || idA !== idB) {
      continue;
    }

    const sharedFields: string[] = [];
    for (const [fieldKey, fieldValA] of Object.entries(objA)) {
      if (
        fieldKey === idKey ||
        VOLATILE_KEYS.has(fieldKey.toLowerCase()) ||
        NON_RESOURCE_NESTED_KEYS.has(fieldKey.toLowerCase()) ||
        !Object.prototype.hasOwnProperty.call(objB, fieldKey)
      ) {
        continue;
      }
      if (canonicalizeJson(fieldValA) === canonicalizeJson(objB[fieldKey])) {
        sharedFields.push(fieldKey);
      }
    }

    if (sharedFields.length >= 1) {
      return {
        leaked: true,
        structuralProof: `matching "${idKey}" and ${String(sharedFields.length)} shared field(s) (${formatKeyList(sharedFields)})`,
      };
    }
  }

  return { leaked: false };
}
