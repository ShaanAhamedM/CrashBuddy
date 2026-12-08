import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { hasControlChar } from '../../core/text-guards.js';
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
  'featureflags',
  'feature_flags',
  'config',
  'settings',
  'orgsettings',
  'org_settings',
  'organizationsettings',
  'tenantsettings',
  'workspacesettings',
  'permissions',
  'plan',
  'plans',
  'tier',
  'tiers',
  'pricing',
  'tenant',
  'tenants',
  'org',
  'organization',
  'workspace',
  'currencies',
  'currency',
  'currencylist',
  'currency_list',
  'locales',
  'roles',
  'error',
  'errors',
  'debug',
  'headers',
  'timing',
  'stats',
]);

const SHARED_CONTEXT_KEY_RE =
  /(?:^|[_-])(?:plans?|tiers?|pricing|tenants?|orgs?|organizations?|workspaces?|teams?|settings|configs?|features?|flags?|currenc(?:y|ies)|locales?|countries|timezones?|permissions?|capabilities|limits|roles?|pagination|paging|pageinfo|meta|metadata|links|stats|timing|headers|debug|errors?)(?:$|[_-])|^(?:org|organization|tenant|workspace|app|site|system|global|feature|currency|billing|subscription)(?:plan|plans|tier|settings|config|flags|features|limits|permissions|currencies|list)$/i;

const EMAIL_VALUE_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
const EMAIL_KEY_RE = /(?:^|[_-])e?mail(?:$|[_-]|address)/i;
const OWNER_ID_KEY_RE =
  /^(?:user_?id|owner_?id|customer_?id|author_?id|created_?by|owner|ssn|tax_?id)$/i;
const PERSON_NAME_KEY_RE =
  /^(?:user_?name|owner_?name|author_?name|customer_?name|full_?name|display_?name)$/i;
const TARGET_ID_OR_OWNER_KEY_RE =
  /(?:^|[_-])(?:id|_id|uuid|user_?id|owner_?id|account_?id|customer_?id|author_?id|member_?id|created_?by|owner|user|author|account|customer|ssn|tax_?id)(?:$|[_-])/i;
const TARGET_NAME_OR_OWNER_KEY_RE =
  /(?:^|[_-])(?:name|user_?name|owner_?name|author_?name|customer_?name|full_?name|display_?name|owner|author|created_?by)(?:$|[_-])/i;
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

function isSharedContextKey(key: string): boolean {
  const lower = key.toLowerCase();
  return NON_RESOURCE_NESTED_KEYS.has(lower) || SHARED_CONTEXT_KEY_RE.test(lower);
}

function toScalarLeafString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function collectScalarLeaves(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 20 || value === null || value === undefined) {
    return;
  }
  const scalar = toScalarLeafString(value);
  if (scalar !== undefined) {
    out.add(scalar);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectScalarLeaves(item, out, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (!VOLATILE_KEYS.has(key.toLowerCase())) {
        collectScalarLeaves(child, out, depth + 1);
      }
    }
  }
}

function extractPrimaryItemId(
  record: Record<string, unknown>,
  candidateKeys: readonly string[],
): string | undefined {
  for (const key of candidateKeys) {
    const rawId = record[key];
    if (isScalarIdentifier(rawId)) {
      return String(rawId).trim();
    }
  }
  return undefined;
}

/**
 * Extracts non-volatile scalar leaf values from a JSON collection response so shared sub-objects
 * present in `userB`'s own listing (excluding `excludeItemId`) are not misreported as `userA` leaks.
 */
export function extractCollectionBaselineLeaves(
  jsonText: string,
  paramName: string,
  excludeItemId?: string,
): ReadonlySet<string> {
  const out = new Set<string>();
  const parsed = tryParseJson(jsonText.trim());
  if (!parsed.ok) {
    return out;
  }
  const stripped = stripVolatileKeysRecursive(parsed.value);
  const items = findCollectionArray(stripped);
  const candidateKeys = Array.from(new Set([paramName, ...IDENTIFIER_KEYS]));

  if (items !== undefined) {
    for (const item of items) {
      if (excludeItemId !== undefined && isPlainObject(item)) {
        const itemId = extractPrimaryItemId(item, candidateKeys);
        if (itemId === excludeItemId) {
          continue;
        }
      }
      collectScalarLeaves(item, out);
    }
    if (isPlainObject(stripped)) {
      for (const [key, val] of Object.entries(stripped)) {
        if (val !== items && !VOLATILE_KEYS.has(key.toLowerCase())) {
          collectScalarLeaves(val, out);
        }
      }
    }
    return out;
  }

  collectScalarLeaves(stripped, out);
  return out;
}

/**
 * Extracts non-shared scalar leaves belonging specifically to `targetItemId` in `userA`'s listing.
 */
export function extractOwnedItemUniqueLeaves(
  jsonText: string,
  paramName: string,
  targetItemId: string,
  excludedLeaves: ReadonlySet<string>,
): ReadonlySet<string> {
  const out = new Set<string>();
  const parsed = tryParseJson(jsonText.trim());
  if (!parsed.ok) {
    return out;
  }
  const stripped = stripVolatileKeysRecursive(parsed.value);
  const items = findCollectionArray(stripped);
  if (items === undefined) {
    return out;
  }
  const candidateKeys = Array.from(new Set([paramName, ...IDENTIFIER_KEYS]));
  for (const item of items) {
    if (!isPlainObject(item)) {
      continue;
    }
    if (extractPrimaryItemId(item, candidateKeys) !== targetItemId) {
      continue;
    }
    for (const [key, val] of Object.entries(item)) {
      if (!VOLATILE_KEYS.has(key.toLowerCase()) && !isSharedContextKey(key)) {
        const itemLeaves = new Set<string>();
        collectScalarLeaves(val, itemLeaves);
        for (const leaf of itemLeaves) {
          if (!excludedLeaves.has(leaf)) {
            out.add(leaf);
          }
        }
      }
    }
  }
  return out;
}

function subtreeHasLeafOutsideSet(
  value: unknown,
  excluded: ReadonlySet<string>,
  skipSharedSubtrees = false,
  depth = 0,
): boolean {
  if (depth > 20 || value === null || value === undefined) {
    return false;
  }
  const scalar = toScalarLeafString(value);
  if (scalar !== undefined) {
    return !excluded.has(scalar);
  }
  if (Array.isArray(value)) {
    return value.some((item) => subtreeHasLeafOutsideSet(item, excluded, skipSharedSubtrees, depth + 1));
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (VOLATILE_KEYS.has(key.toLowerCase())) {
        continue;
      }
      if (skipSharedSubtrees && isSharedContextKey(key)) {
        continue;
      }
      if (subtreeHasLeafOutsideSet(child, excluded, skipSharedSubtrees, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

interface UserAIdentityLeaf {
  readonly keyPath: string;
  readonly keyLower: string;
  readonly valueStr: string;
  readonly kind: 'email' | 'ownerId' | 'name';
}

function recordLooksLikePersonOrAccount(record: Record<string, unknown>): boolean {
  return Object.keys(record).some((k) => {
    const lower = k.toLowerCase();
    return (
      EMAIL_KEY_RE.test(lower) ||
      OWNER_ID_KEY_RE.test(lower) ||
      PERSON_NAME_KEY_RE.test(lower) ||
      lower === 'role' ||
      lower === 'username'
    );
  });
}

function collectUserAIdentityLeaves(
  value: unknown,
  excluded: ReadonlySet<string> | undefined,
  extraOwnedLeaves: ReadonlySet<string> | undefined,
): readonly UserAIdentityLeaf[] {
  const results: UserAIdentityLeaf[] = [];
  const seen = new Set<string>();

  const pushLeaf = (
    keyPath: string,
    keyLower: string,
    valueStr: string,
    kind: 'email' | 'ownerId' | 'name',
  ): void => {
    if (excluded?.has(valueStr) === true) {
      return;
    }
    const dedup = `${kind}:${valueStr.toLowerCase()}`;
    if (!seen.has(dedup)) {
      seen.add(dedup);
      results.push({ keyPath, keyLower, valueStr, kind });
    }
  };

  const walk = (
    node: unknown,
    pathPrefix: string,
    parentRecord: Record<string, unknown> | undefined,
    insideSharedContext: boolean,
    depth: number,
  ): void => {
    if (depth > 20 || node === null || node === undefined) {
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item, pathPrefix, undefined, insideSharedContext, depth + 1);
      }
      return;
    }
    if (isPlainObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        const lower = key.toLowerCase();
        if (VOLATILE_KEYS.has(lower)) {
          continue;
        }
        const childPath = pathPrefix.length > 0 ? `${pathPrefix}.${key}` : key;
        const childShared = insideSharedContext || isSharedContextKey(key);
        const scalar = toScalarLeafString(child);
        if (scalar !== undefined) {
          if (
            EMAIL_VALUE_RE.test(scalar) ||
            (!childShared && typeof child === 'string' && scalar.length >= 3 && EMAIL_KEY_RE.test(lower))
          ) {
            pushLeaf(childPath, lower, scalar, 'email');
          } else if (!childShared && OWNER_ID_KEY_RE.test(lower) && scalar.length >= 2) {
            pushLeaf(childPath, lower, scalar, 'ownerId');
          } else if (
            !childShared &&
            typeof child === 'string' &&
            scalar.length >= 2 &&
            (PERSON_NAME_KEY_RE.test(lower) ||
              (lower === 'name' && parentRecord !== undefined && recordLooksLikePersonOrAccount(parentRecord)))
          ) {
            pushLeaf(childPath, lower, scalar, 'name');
          }
        } else {
          walk(child, childPath, node, childShared, depth + 1);
        }
      }
    }
  };

  walk(value, '', undefined, false, 0);

  if (extraOwnedLeaves !== undefined) {
    for (const leaf of extraOwnedLeaves) {
      if (EMAIL_VALUE_RE.test(leaf)) {
        pushLeaf('email', 'email', leaf, 'email');
      }
    }
  }

  return results;
}

function findMatchingUserAIdentityLeakInChallenger(
  challengerValue: unknown,
  identityLeavesA: readonly UserAIdentityLeaf[],
  excluded: ReadonlySet<string> | undefined,
): { readonly sourcePath: string; readonly targetPath: string } | undefined {
  if (identityLeavesA.length === 0) {
    return undefined;
  }

  const walk = (
    node: unknown,
    pathPrefix: string,
    insideSharedContext: boolean,
    depth: number,
  ): { readonly sourcePath: string; readonly targetPath: string } | undefined => {
    if (depth > 20 || node === null || node === undefined) {
      return undefined;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = walk(item, pathPrefix, insideSharedContext, depth + 1);
        if (hit !== undefined) {
          return hit;
        }
      }
      return undefined;
    }
    if (isPlainObject(node)) {
      for (const [key, child] of Object.entries(node)) {
        const lower = key.toLowerCase();
        if (VOLATILE_KEYS.has(lower)) {
          continue;
        }
        const childPath = pathPrefix.length > 0 ? `${pathPrefix}.${key}` : key;
        const childShared = insideSharedContext || isSharedContextKey(key);
        const scalar = toScalarLeafString(child);
        if (scalar !== undefined) {
          if (excluded?.has(scalar) !== true) {
            for (const aLeaf of identityLeavesA) {
              if (aLeaf.kind === 'email' && scalar.toLowerCase() === aLeaf.valueStr.toLowerCase()) {
                return { sourcePath: aLeaf.keyPath, targetPath: childPath };
              }
              if (
                aLeaf.kind === 'ownerId' &&
                scalar === aLeaf.valueStr &&
                (lower === aLeaf.keyLower || TARGET_ID_OR_OWNER_KEY_RE.test(lower))
              ) {
                return { sourcePath: aLeaf.keyPath, targetPath: childPath };
              }
              if (
                !childShared &&
                aLeaf.kind === 'name' &&
                scalar === aLeaf.valueStr &&
                TARGET_NAME_OR_OWNER_KEY_RE.test(lower)
              ) {
                return { sourcePath: aLeaf.keyPath, targetPath: childPath };
              }
            }
          }
        } else {
          const hit = walk(child, childPath, childShared, depth + 1);
          if (hit !== undefined) {
            return hit;
          }
        }
      }
    }
    return undefined;
  };

  return walk(challengerValue, '', false, 0);
}

function haveConflictingPrimaryIdentities(
  objA: Record<string, unknown>,
  objB: Record<string, unknown>,
): boolean {
  const keysB = new Map<string, string>();
  for (const key of Object.keys(objB)) {
    keysB.set(key.toLowerCase(), key);
  }
  const checkKeys = ['id', '_id', 'uuid', 'email', 'userid', 'user_id', 'ownerid', 'owner_id'];
  for (const keyA of Object.keys(objA)) {
    const lower = keyA.toLowerCase();
    if (!checkKeys.includes(lower)) {
      continue;
    }
    const keyB = keysB.get(lower);
    if (keyB === undefined) {
      continue;
    }
    const valA = toScalarLeafString(objA[keyA]);
    const valB = toScalarLeafString(objB[keyB]);
    if (valA !== undefined && valB !== undefined && valA.toLowerCase() !== valB.toLowerCase()) {
      return true;
    }
  }
  return false;
}

function unwrapPrimaryResourceObject(record: Record<string, unknown>): Record<string, unknown> {
  for (const wrapperKey of WRAPPER_OBJECT_KEYS) {
    const candidate = record[wrapperKey];
    if (isPlainObject(candidate) && Object.keys(candidate).length > 0) {
      return candidate;
    }
  }

  const hasOwnResourceMarkers = Object.keys(record).some((key) => {
    const lower = key.toLowerCase();
    return (
      IDENTIFIER_KEYS.some((idKey) => idKey === lower && isScalarIdentifier(record[key])) ||
      OWNERSHIP_HINT_KEYS.has(lower)
    );
  });
  if (hasOwnResourceMarkers) {
    return record;
  }

  for (const [key, val] of Object.entries(record)) {
    if (
      !isSharedContextKey(key) &&
      isPlainObject(val) &&
      IDENTIFIER_KEYS.some((idKey) => isScalarIdentifier(val[idKey]))
    ) {
      return val;
    }
  }

  return record;
}

export interface LeakComparisonContext {
  /** Scalar leaf values observed in userB's own listing of the same collection or public listings. */
  readonly userBCollectionLeaves?: ReadonlySet<string>;
  /** Scalar leaf values unique to userA's own item in userA's listing of the same collection. */
  readonly userAListingLeaves?: ReadonlySet<string>;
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
  context?: LeakComparisonContext,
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

  const userBLeaves = context?.userBCollectionLeaves;

  if (Array.isArray(parsedA.value) && Array.isArray(parsedB.value)) {
    const normArrA = stripVolatileKeysRecursive(parsedA.value);
    const normArrB = stripVolatileKeysRecursive(parsedB.value);
    if (
      parsedA.value.length > 0 &&
      canonicalizeJson(normArrA) === canonicalizeJson(normArrB)
    ) {
      if (
        userBLeaves !== undefined &&
        userBLeaves.size > 0 &&
        !subtreeHasLeafOutsideSet(normArrA, userBLeaves)
      ) {
        return { leaked: false };
      }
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
  const identityLeavesA = collectUserAIdentityLeaves(normA, userBLeaves, context?.userAListingLeaves);

  if (keysA.length > 0 && canonicalizeJson(normA) === canonicalizeJson(normB)) {
    const onlySharedContextContainers = keysA.every(
      (k) => isSharedContextKey(k) && (isPlainObject(normA[k]) || Array.isArray(normA[k])),
    );
    if (onlySharedContextContainers && identityLeavesA.length === 0) {
      return { leaked: false };
    }
    if (
      userBLeaves !== undefined &&
      userBLeaves.size > 0 &&
      !subtreeHasLeafOutsideSet(normA, userBLeaves, true) &&
      identityLeavesA.length === 0
    ) {
      return { leaked: false };
    }
    return {
      leaked: true,
      structuralProof: `identical JSON resource (${String(keysA.length)} key(s): ${formatKeyList(keysA)})`,
    };
  }

  const objA = unwrapPrimaryResourceObject(normA);
  const objB = unwrapPrimaryResourceObject(normB);
  const conflictingPrimaryEntities = haveConflictingPrimaryIdentities(objA, objB);

  // Only treat an identical nested object as an IDOR when it is NOT shared envelope/catalog metadata
  // (e.g. plan, tenant, orgSettings, featureFlags, currencies, pagination) and carries userA-specific data.
  for (const key of keysA) {
    const lowerKey = key.toLowerCase();
    const childA = normA[key];
    const childB = normB[key];
    if (
      !isPlainObject(childA) ||
      !isPlainObject(childB) ||
      isEmptyWrapperObject(childA) ||
      Object.keys(childA).length < 2 ||
      canonicalizeJson(childA) !== canonicalizeJson(childB)
    ) {
      continue;
    }

    if (isSharedContextKey(key)) {
      const sharedSubtreeLeak = findMatchingUserAIdentityLeakInChallenger(
        childB,
        identityLeavesA,
        userBLeaves,
      );
      if (sharedSubtreeLeak === undefined) {
        continue;
      }
    } else {
      if (!WRAPPER_OBJECT_KEY_SET.has(lowerKey) && !objectLooksLikeResource(childA)) {
        continue;
      }
      if (
        userBLeaves !== undefined &&
        userBLeaves.size > 0 &&
        !subtreeHasLeafOutsideSet(childA, userBLeaves, true)
      ) {
        continue;
      }
      if (conflictingPrimaryEntities) {
        const childIdentityLeak = findMatchingUserAIdentityLeakInChallenger(
          childB,
          identityLeavesA,
          userBLeaves,
        );
        if (childIdentityLeak === undefined) {
          continue;
        }
      }
    }

    const childKeys = Object.keys(childA);
    return {
      leaked: true,
      structuralProof: `identical nested "${sanitizeForTerminal(key)}" object (${String(childKeys.length)} key(s): ${formatKeyList(childKeys)})`,
    };
  }

  for (const idKey of IDENTIFIER_KEYS) {
    const idA = objA[idKey];
    const idB = objB[idKey];
    if (!isScalarIdentifier(idA) || !isScalarIdentifier(idB) || idA !== idB) {
      continue;
    }
    const idStr = String(idA).trim();
    const idSharedWithUserB = userBLeaves?.has(idStr) === true;

    const sharedFields: string[] = [];
    for (const [fieldKey, fieldValA] of Object.entries(objA)) {
      if (
        fieldKey === idKey ||
        VOLATILE_KEYS.has(fieldKey.toLowerCase()) ||
        isSharedContextKey(fieldKey) ||
        !Object.prototype.hasOwnProperty.call(objB, fieldKey)
      ) {
        continue;
      }
      if (canonicalizeJson(fieldValA) !== canonicalizeJson(objB[fieldKey])) {
        continue;
      }
      if (
        userBLeaves !== undefined &&
        userBLeaves.size > 0 &&
        !subtreeHasLeafOutsideSet(fieldValA, userBLeaves, true)
      ) {
        continue;
      }
      sharedFields.push(fieldKey);
    }

    if (sharedFields.length >= 1 && (!idSharedWithUserB || identityLeavesA.length > 0)) {
      return {
        leaked: true,
        structuralProof: `matching "${idKey}" and ${String(sharedFields.length)} shared field(s) (${formatKeyList(sharedFields)})`,
      };
    }
  }

  const directIdentityLeak = findMatchingUserAIdentityLeakInChallenger(
    normB,
    identityLeavesA,
    userBLeaves,
  );
  if (directIdentityLeak !== undefined) {
    return {
      leaked: true,
      structuralProof: `shared ownership/identity field from userA "${sanitizeForTerminal(directIdentityLeak.sourcePath)}" found in challenger "${sanitizeForTerminal(directIdentityLeak.targetPath)}"`,
    };
  }

  return { leaked: false };
}
