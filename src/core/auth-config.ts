import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveSafeProbeUrl } from '../checks/http-probe.js';
import { getFsErrorCode } from '../discovery/fs-utils.js';
import type { AuthConfig, AuthIdentity } from '../types/auth.js';
import { sanitizeForTerminal } from './terminal-text.js';

const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c)/i;
const URL_USERINFO_RE = /\b(https?:\/\/)([^/\s"'@]+)@/gi;
const URL_QUERY_RE = /([?&])([^=&\s"'#]+)=([^&\s"'#]+)/g;
const URL_FRAGMENT_RE = /(https?:\/\/[^\s"']*#|\/[^\s"']*#)[^\s"']+/g;
const AUTH_SCHEME_VALUE_RE = /^(?:Bearer|Basic|Token|ApiKey)\s+(\S+)$/i;
const ALLOWED_TOP_LEVEL_KEYS = new Set(['userA', 'userB']);
const ALLOWED_IDENTITY_KEYS = new Set(['label', 'headers', 'ownedRoutes']);
const FORBIDDEN_AUTH_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
]);

// RFC 9110 §5.5 forbids C0 control characters (except HTAB) and DEL in HTTP header field values.
function hasDisallowedHeaderControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09) || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export interface ParsedHeaderEntry {
  readonly name: string;
  readonly value: string;
}

export interface CliAuthOptions {
  readonly authConfigPath?: string;
  readonly userAHeaders?: readonly string[];
  readonly userBHeaders?: readonly string[];
  readonly ownedRoutes?: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateHeaderNameAndValue(
  name: string,
  value: string,
  contextLabel: string,
): ParsedHeaderEntry {
  const trimmedName = name.trim();
  if (!HTTP_HEADER_TOKEN_RE.test(trimmedName)) {
    throw new Error(
      `Invalid HTTP header name in ${contextLabel}: header names must contain valid HTTP token characters.`,
    );
  }

  if (FORBIDDEN_AUTH_HEADERS.has(trimmedName.toLowerCase())) {
    throw new Error(
      `Disallowed transport header "${sanitizeForTerminal(trimmedName)}" in ${contextLabel}: framing/hop-by-hop headers cannot be used as auth headers.`,
    );
  }

  if (hasDisallowedHeaderControlChar(value)) {
    throw new Error(
      `Invalid value for HTTP header "${sanitizeForTerminal(trimmedName)}" in ${contextLabel}: control characters (CR, LF, NUL, ESC, DEL) are not allowed.`,
    );
  }

  const trimmedValue = value.trim();
  if (trimmedValue.length === 0) {
    throw new Error(
      `Invalid value for HTTP header "${sanitizeForTerminal(trimmedName)}" in ${contextLabel}: value cannot be empty.`,
    );
  }

  return { name: trimmedName, value: trimmedValue };
}

function mergeHeaderEntries(
  base: Readonly<Record<string, string>>,
  overrides: readonly ParsedHeaderEntry[],
  contextLabel = 'CLI header flags',
): Readonly<Record<string, string>> {
  const byLowerName = new Map<string, ParsedHeaderEntry>();

  for (const [name, value] of Object.entries(base)) {
    byLowerName.set(name.toLowerCase(), { name, value });
  }

  // Track override keys seen within this batch: combine repeated Cookie flags with '; ',
  // and reject duplicate non-Cookie headers within the same batch (while still letting CLI override file config).
  const seenOverrideKeys = new Set<string>();
  for (const entry of overrides) {
    const lower = entry.name.toLowerCase();
    const existing = byLowerName.get(lower);
    if (seenOverrideKeys.has(lower)) {
      if (lower === 'cookie' && existing !== undefined) {
        byLowerName.set(lower, {
          name: existing.name,
          value: `${existing.value}; ${entry.value}`,
        });
        continue;
      }
      throw new Error(
        `Duplicate header "${sanitizeForTerminal(entry.name)}" (case-insensitive) in ${contextLabel}.`,
      );
    }
    byLowerName.set(lower, entry);
    seenOverrideKeys.add(lower);
  }

  return Object.fromEntries(Array.from(byLowerName.values(), (entry) => [entry.name, entry.value]));
}

function deduplicateStrings(values: readonly string[]): readonly string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

/**
 * Formats a route path safely for terminal output and evidence by redacting any query parameter
 * values and URL fragments (`#...`).
 */
export function redactRouteForDisplay(routePath: string): string {
  const hashIndex = routePath.indexOf('#');
  const beforeHash = hashIndex >= 0 ? routePath.slice(0, hashIndex) : routePath;
  const fragmentSuffix = hashIndex >= 0 ? '#[REDACTED]' : '';

  const queryIndex = beforeHash.indexOf('?');
  if (queryIndex === -1) {
    return `${sanitizeForTerminal(beforeHash)}${fragmentSuffix}`;
  }

  const pathname = sanitizeForTerminal(beforeHash.slice(0, queryIndex));
  const rawQuery = beforeHash.slice(queryIndex + 1);
  if (rawQuery === '') {
    return `${pathname}${fragmentSuffix}`;
  }

  const redactedParams = rawQuery.split('&').map((segment) => {
    const eqIndex = segment.indexOf('=');
    if (eqIndex === -1) {
      return '[REDACTED]';
    }
    const key = sanitizeForTerminal(segment.slice(0, eqIndex));
    return `${key}=[REDACTED]`;
  });

  return `${pathname}?${redactedParams.join('&')}${fragmentSuffix}`;
}

function collectHeaderSecretTokens(headerName: string, headerValue: string, target: Set<string>): void {
  const pushVariant = (candidate: string): void => {
    if (candidate.length >= 3) {
      target.add(candidate);
      const encoded = encodeURIComponent(candidate);
      if (encoded !== candidate) {
        target.add(encoded);
      }
    }
  };

  pushVariant(headerValue);

  const schemeMatch = AUTH_SCHEME_VALUE_RE.exec(headerValue);
  if (schemeMatch?.[1] !== undefined) {
    pushVariant(schemeMatch[1]);
  }

  if (headerName.toLowerCase() === 'cookie') {
    for (const pair of headerValue.split(';')) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx >= 0) {
        const cookieVal = pair.slice(eqIdx + 1).trim();
        if (cookieVal.length >= 4) {
          pushVariant(cookieVal);
        }
      }
    }
  }
}

/**
 * Scrubs any configured auth header values (raw, token suffixes, cookie values, or URL-encoded)
 * and embedded URL query parameter values / URL fragments from diagnostic text so credentials
 * can never leak into logs or evidence.
 */
export function redactAuthSecretsFromText(text: string, auth?: AuthConfig): string {
  let scrubbed = text
    .replace(URL_USERINFO_RE, '$1[REDACTED]@')
    .replace(URL_QUERY_RE, (_match, sep: string, key: string) => {
      return `${sep}${key}=[REDACTED]`;
    })
    .replace(URL_FRAGMENT_RE, '$1[REDACTED]');

  const secretSet = new Set<string>();
  for (const identity of [auth?.userA, auth?.userB]) {
    if (identity === undefined) {
      continue;
    }
    for (const [headerName, val] of Object.entries(identity.headers)) {
      collectHeaderSecretTokens(headerName, val, secretSet);
    }
  }

  // Scrub longest values first so partial substrings do not leave fragments behind.
  const secretsToScrub = Array.from(secretSet).sort((a, b) => b.length - a.length);
  for (const secret of secretsToScrub) {
    if (scrubbed.includes(secret)) {
      scrubbed = scrubbed.split(secret).join('[REDACTED]');
    }
  }

  return sanitizeForTerminal(scrubbed);
}

/**
 * Formats an authenticated header map safely by emitting header names only (never values).
 */
export function redactHeaderSummary(headers: Readonly<Record<string, string>>): string {
  const names: string[] = [];
  const seenLower = new Set<string>();

  for (const key of Object.keys(headers)) {
    const trimmed = key.trim();
    if (trimmed === '') {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      names.push(sanitizeForTerminal(trimmed));
    }
  }

  return names.length > 0 ? names.join(', ') : '[none]';
}

/**
 * Parses a `"Name: Value"` CLI auth header option without ever echoing credential values in errors.
 */
export function parseHeaderFlagValue(raw: string): ParsedHeaderEntry {
  const colonIndex = raw.indexOf(':');
  if (colonIndex <= 0) {
    throw new Error('Invalid header format: expected "Name: Value".');
  }

  const rawName = raw.slice(0, colonIndex);
  const rawValue = raw.slice(colonIndex + 1);
  return validateHeaderNameAndValue(rawName, rawValue, 'CLI header flag');
}

function hasPathTraversalSegment(pathname: string): boolean {
  if (ENCODED_TRAVERSAL_RE.test(pathname)) {
    return true;
  }
  return pathname
    .split('/')
    .some((segment) => segment === '.' || segment === '..');
}

/**
 * Normalizes and validates an explicit owned route path (preserving optional query parameters
 * while stripping URL fragments and rejecting path traversal or cross-origin inputs).
 */
export function normalizeOwnedRoutePath(raw: string): string {
  const trimmed = raw.trim();
  const safeDisplay = redactRouteForDisplay(trimmed);
  if (trimmed === '') {
    throw new Error('Owned route path cannot be empty.');
  }
  if (hasControlChar(trimmed) || trimmed.includes('\\')) {
    throw new Error(`Invalid owned route path "${safeDisplay}": unsafe characters.`);
  }
  if (trimmed.includes('*')) {
    throw new Error(
      `Invalid owned route path "${safeDisplay}": wildcards are not supported; specify concrete GET endpoints.`,
    );
  }
  if (trimmed.startsWith('//') || SCHEME_PREFIX_RE.test(trimmed)) {
    throw new Error(
      `Invalid owned route path "${safeDisplay}": specify a same-origin relative path, not a full URL.`,
    );
  }

  // Strip URL fragments (#...) since fragments are never transmitted over HTTP.
  const hashIndex = trimmed.indexOf('#');
  const withoutFragment = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;

  const queryIndex = withoutFragment.indexOf('?');
  const rawPath = queryIndex >= 0 ? withoutFragment.slice(0, queryIndex) : withoutFragment;
  const rawQuery = queryIndex >= 0 ? withoutFragment.slice(queryIndex) : '';

  if (rawPath.trim() === '') {
    throw new Error(`Invalid owned route path "${safeDisplay}": missing route pathname.`);
  }

  const withLeadingSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  let cleanPath = withLeadingSlash.replace(/\/{2,}/g, '/');
  if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
    cleanPath = cleanPath.slice(0, -1);
  }

  if (hasPathTraversalSegment(cleanPath)) {
    throw new Error(
      `Invalid owned route path "${safeDisplay}": dot or encoded path-traversal segments are not allowed.`,
    );
  }

  const normalized = `${cleanPath}${rawQuery}`;
  try {
    resolveSafeProbeUrl('http://localhost', normalized);
  } catch {
    throw new Error(`Invalid owned route path "${safeDisplay}": failed safe same-origin validation.`);
  }
  return normalized;
}

function parseIdentityObject(
  rawIdentity: unknown,
  identityKey: 'userA' | 'userB',
  sourceLabel: string,
): AuthIdentity {
  if (!isPlainObject(rawIdentity)) {
    throw new Error(
      `Invalid "${identityKey}" in auth config (${sanitizeForTerminal(sourceLabel)}): expected a JSON object.`,
    );
  }

  for (const key of Object.keys(rawIdentity)) {
    if (!ALLOWED_IDENTITY_KEYS.has(key)) {
      throw new Error(
        `Unknown property "${sanitizeForTerminal(key)}" in auth config "${identityKey}" (${sanitizeForTerminal(sourceLabel)}).`,
      );
    }
  }

  const rawLabel = rawIdentity['label'];
  let label: string | undefined;
  if (rawLabel !== undefined) {
    if (typeof rawLabel !== 'string' || rawLabel.trim() === '') {
      throw new Error(
        `Invalid "${identityKey}.label" in auth config (${sanitizeForTerminal(sourceLabel)}): must be a non-empty string.`,
      );
    }
    label = sanitizeForTerminal(rawLabel.trim());
  }

  const rawHeaders = rawIdentity['headers'];
  if (!isPlainObject(rawHeaders)) {
    throw new Error(
      `Invalid "${identityKey}.headers" in auth config (${sanitizeForTerminal(sourceLabel)}): expected a non-empty object mapping header names to values.`,
    );
  }

  const headerEntries: ParsedHeaderEntry[] = [];
  const seenLowerHeaders = new Set<string>();
  for (const [headerName, headerVal] of Object.entries(rawHeaders)) {
    if (typeof headerVal !== 'string') {
      throw new Error(
        `Invalid header value for "${sanitizeForTerminal(headerName)}" in "${identityKey}.headers" (${sanitizeForTerminal(sourceLabel)}): expected a non-empty string.`,
      );
    }
    const validated = validateHeaderNameAndValue(headerName, headerVal, `${identityKey}.headers`);
    const lowerName = validated.name.toLowerCase();
    if (seenLowerHeaders.has(lowerName)) {
      throw new Error(
        `Duplicate header "${sanitizeForTerminal(validated.name)}" (case-insensitive) in "${identityKey}.headers" (${sanitizeForTerminal(sourceLabel)}).`,
      );
    }
    seenLowerHeaders.add(lowerName);
    headerEntries.push(validated);
  }

  if (headerEntries.length === 0) {
    throw new Error(
      `Invalid "${identityKey}.headers" in auth config (${sanitizeForTerminal(sourceLabel)}): at least one auth header is required.`,
    );
  }

  const headers = mergeHeaderEntries({}, headerEntries);

  const rawOwnedRoutes = rawIdentity['ownedRoutes'];
  let ownedRoutes: readonly string[] | undefined;
  if (rawOwnedRoutes !== undefined) {
    if (!Array.isArray(rawOwnedRoutes)) {
      throw new Error(
        `Invalid "${identityKey}.ownedRoutes" in auth config (${sanitizeForTerminal(sourceLabel)}): expected an array of route paths.`,
      );
    }

    const parsedRoutes: string[] = [];
    for (const item of rawOwnedRoutes) {
      if (typeof item !== 'string') {
        throw new Error(
          `Invalid entry in "${identityKey}.ownedRoutes" (${sanitizeForTerminal(sourceLabel)}): expected route path strings.`,
        );
      }
      parsedRoutes.push(normalizeOwnedRoutePath(item));
    }
    ownedRoutes = deduplicateStrings(parsedRoutes);
  }

  return {
    ...(label !== undefined ? { label } : {}),
    headers,
    ...(ownedRoutes !== undefined && ownedRoutes.length > 0 ? { ownedRoutes } : {}),
  };
}

/**
 * Validates an unknown parsed value into a strict `AuthConfig` without exposing raw secret values.
 */
export function parseAuthConfigObject(raw: unknown, sourceLabel = 'auth config'): AuthConfig {
  if (!isPlainObject(raw)) {
    throw new Error(
      `Invalid auth config (${sanitizeForTerminal(sourceLabel)}): root value must be a JSON object.`,
    );
  }

  for (const key of Object.keys(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(
        `Unknown top-level key "${sanitizeForTerminal(key)}" in auth config (${sanitizeForTerminal(sourceLabel)}); allowed keys are "userA" and "userB".`,
      );
    }
  }

  const userA =
    raw['userA'] !== undefined
      ? parseIdentityObject(raw['userA'], 'userA', sourceLabel)
      : undefined;
  const userB =
    raw['userB'] !== undefined
      ? parseIdentityObject(raw['userB'], 'userB', sourceLabel)
      : undefined;

  if (userA === undefined && userB === undefined) {
    throw new Error(
      `Auth config (${sanitizeForTerminal(sourceLabel)}) must configure at least "userA" or "userB".`,
    );
  }

  return {
    ...(userA !== undefined ? { userA } : {}),
    ...(userB !== undefined ? { userB } : {}),
  };
}

function parseAuthJsonSafely(
  rawContent: string,
  resolvedPath: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    const parsed: unknown = JSON.parse(rawContent);
    return { ok: true, value: parsed };
  } catch (parseError: unknown) {
    if (parseError instanceof SyntaxError) {
      // Intentionally do not propagate V8 SyntaxError because its message includes raw JSON
      // snippets around the parse error that could contain secret credentials.
      return { ok: false };
    }
    throw new Error(
      `Unexpected failure parsing auth config JSON at "${sanitizeForTerminal(resolvedPath)}".`,
      { cause: parseError },
    );
  }
}

/**
 * Loads and validates an `--auth-config` JSON file from disk without ever exposing JSON contents,
 * raw parse snippets, or tokens in error messages or `error.cause`.
 */
export async function loadAuthConfigFile(filePath: string): Promise<AuthConfig> {
  const trimmedPath = filePath.trim();
  if (trimmedPath === '') {
    throw new Error('Auth config file path cannot be empty.');
  }

  const resolvedPath = resolve(trimmedPath);
  let rawContent: string;
  try {
    rawContent = await readFile(resolvedPath, 'utf8');
  } catch (readError: unknown) {
    const code = getFsErrorCode(readError) ?? 'READ_ERROR';
    throw new Error(
      `Unable to read auth config file "${sanitizeForTerminal(resolvedPath)}" (${sanitizeForTerminal(code)}).`,
      { cause: readError },
    );
  }

  const parsedResult = parseAuthJsonSafely(rawContent, resolvedPath);
  if (!parsedResult.ok) {
    throw new Error(
      `Failed to parse auth config JSON at "${sanitizeForTerminal(resolvedPath)}": invalid JSON syntax.`,
    );
  }

  return parseAuthConfigObject(parsedResult.value, resolvedPath);
}

/**
 * Loads optional `--auth-config` and merges repeatable CLI `--user-a-header`,
 * `--user-b-header`, and `--owned-route` flags into a single `AuthConfig`.
 */
export async function loadAndMergeAuthConfig(options: CliAuthOptions): Promise<AuthConfig | undefined> {
  const hasConfigFile = options.authConfigPath !== undefined;
  const cliAEntries = (options.userAHeaders ?? []).map(parseHeaderFlagValue);
  const cliBEntries = (options.userBHeaders ?? []).map(parseHeaderFlagValue);
  const cliOwnedRoutes = (options.ownedRoutes ?? []).map(normalizeOwnedRoutePath);

  if (!hasConfigFile && cliAEntries.length === 0 && cliBEntries.length === 0 && cliOwnedRoutes.length === 0) {
    return undefined;
  }

  const fileConfig =
    options.authConfigPath !== undefined ? await loadAuthConfigFile(options.authConfigPath) : undefined;

  let userA: AuthIdentity | undefined = fileConfig?.userA;
  if (cliAEntries.length > 0) {
    const mergedHeaders = mergeHeaderEntries(
      fileConfig?.userA?.headers ?? {},
      cliAEntries,
      '--user-a-header flags',
    );
    userA = {
      ...(fileConfig?.userA?.label !== undefined ? { label: fileConfig.userA.label } : {}),
      headers: mergedHeaders,
      ...(fileConfig?.userA?.ownedRoutes !== undefined ? { ownedRoutes: fileConfig.userA.ownedRoutes } : {}),
    };
  }

  if (cliOwnedRoutes.length > 0) {
    if (userA === undefined || Object.keys(userA.headers).length === 0) {
      throw new Error(
        '--owned-route requires primary userA auth headers via --user-a-header or "userA" in --auth-config.',
      );
    }
    const mergedRoutes = deduplicateStrings([...(userA.ownedRoutes ?? []), ...cliOwnedRoutes]);
    userA = {
      ...(userA.label !== undefined ? { label: userA.label } : {}),
      headers: userA.headers,
      ownedRoutes: mergedRoutes,
    };
  }

  let userB: AuthIdentity | undefined = fileConfig?.userB;
  if (cliBEntries.length > 0) {
    const mergedHeaders = mergeHeaderEntries(
      fileConfig?.userB?.headers ?? {},
      cliBEntries,
      '--user-b-header flags',
    );
    userB = {
      ...(fileConfig?.userB?.label !== undefined ? { label: fileConfig.userB.label } : {}),
      headers: mergedHeaders,
      ...(fileConfig?.userB?.ownedRoutes !== undefined ? { ownedRoutes: fileConfig.userB.ownedRoutes } : {}),
    };
  }

  return {
    ...(userA !== undefined ? { userA } : {}),
    ...(userB !== undefined ? { userB } : {}),
  };
}
