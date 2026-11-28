import { sanitizeForTerminal } from '../../core/terminal-text.js';

const PREFERRED_COLLECTION_KEYS = ['data', 'items', 'results', 'records'] as const;
const WRAPPER_OBJECT_KEYS = ['data', 'item', 'record', 'result', 'order', 'resource'] as const;
const IDENTIFIER_KEYS = ['id', '_id', 'uuid', 'slug'] as const;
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
const VOLATILE_TOP_LEVEL_KEYS = new Set([
  'requestedby',
  'requestid',
  'traceid',
  'correlationid',
  'timestamp',
  'servertime',
  'took',
  'durationms',
  'viewer',
  'currentuser',
  'actor',
  'requester',
]);
const SAFE_ID_CHARS_RE = /^[^/?#\s]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function tryParseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (parseError: unknown) {
    void parseError;
    return { ok: false };
  }
}

function isScalarIdentifier(value: unknown): value is string | number {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 && SAFE_ID_CHARS_RE.test(trimmed);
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

/**
 * Extracts up to `maxIds` candidate item identifiers from a JSON list response for generic auto-ID probing.
 */
export function extractAutoDiscoveredIds(
  jsonText: string,
  paramName: string,
  maxIds = 3,
): readonly string[] {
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
  const ids: string[] = [];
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
        ids.push(normalized);
      }
      break;
    }
    if (ids.length >= maxIds) {
      break;
    }
  }

  return ids;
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

  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort((a, b) => a.localeCompare(b));
  const serializedEntries = sortedKeys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(record[key])}`);
  return `{${serializedEntries.join(',')}}`;
}

function stripVolatileTopLevelKeys(record: Record<string, unknown>): Record<string, unknown> {
  const retained: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(record)) {
    if (!VOLATILE_TOP_LEVEL_KEYS.has(key.toLowerCase())) {
      Object.defineProperty(retained, key, {
        value: val,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return Object.keys(retained).length > 0 ? retained : record;
}

function formatKeyList(keys: readonly string[], limit = 6): string {
  const safeKeys = keys.slice(0, limit).map((k) => sanitizeForTerminal(k));
  const suffix = keys.length > limit ? `, +${String(keys.length - limit)} more` : '';
  return `${safeKeys.join(', ')}${suffix}`;
}

function unwrapPrimaryResourceObject(record: Record<string, unknown>): Record<string, unknown> {
  for (const wrapperKey of WRAPPER_OBJECT_KEYS) {
    const candidate = record[wrapperKey];
    if (isPlainObject(candidate) && Object.keys(candidate).length > 0) {
      return candidate;
    }
  }

  for (const val of Object.values(record)) {
    if (isPlainObject(val) && IDENTIFIER_KEYS.some((idKey) => isScalarIdentifier(val[idKey]))) {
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
    if (trimmedA.length >= 16 && trimmedA === trimmedB) {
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
    if (
      parsedA.value.length > 0 &&
      canonicalizeJson(parsedA.value) === canonicalizeJson(parsedB.value)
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

  const normA = stripVolatileTopLevelKeys(parsedA.value);
  const normB = stripVolatileTopLevelKeys(parsedB.value);
  const keysA = Object.keys(normA);

  if (keysA.length > 0 && canonicalizeJson(normA) === canonicalizeJson(normB)) {
    return {
      leaked: true,
      structuralProof: `identical JSON resource (${String(keysA.length)} key(s): ${formatKeyList(keysA)})`,
    };
  }

  for (const key of keysA) {
    const childA = normA[key];
    const childB = normB[key];
    if (
      isPlainObject(childA) &&
      isPlainObject(childB) &&
      Object.keys(childA).length >= 2 &&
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
        VOLATILE_TOP_LEVEL_KEYS.has(fieldKey.toLowerCase()) ||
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
