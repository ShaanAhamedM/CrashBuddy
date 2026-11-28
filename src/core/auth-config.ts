import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { resolveSafeProbeUrl } from '../checks/http-probe.js';
import type { AuthConfig, AuthIdentity } from '../types/auth.js';
import { sanitizeForTerminal } from './terminal-text.js';

const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HEADER_CONTROL_CHARS_RE = /[\r\n\0]/;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ALLOWED_TOP_LEVEL_KEYS = new Set(['userA', 'userB']);
const ALLOWED_IDENTITY_KEYS = new Set(['label', 'headers', 'ownedRoutes']);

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

function validateHeaderNameAndValue(name: string, value: string, contextLabel: string): ParsedHeaderEntry {
  const trimmedName = name.trim();
  if (!HTTP_HEADER_TOKEN_RE.test(trimmedName)) {
    throw new Error(
      `Invalid HTTP header name in ${contextLabel}: header names must contain valid HTTP token characters.`,
    );
  }

  if (HEADER_CONTROL_CHARS_RE.test(value)) {
    throw new Error(
      `Invalid value for HTTP header "${sanitizeForTerminal(trimmedName)}" in ${contextLabel}: CR, LF, and NUL bytes are not allowed.`,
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
): Readonly<Record<string, string>> {
  const byLowerName = new Map<string, ParsedHeaderEntry>();

  for (const [name, value] of Object.entries(base)) {
    byLowerName.set(name.toLowerCase(), { name, value });
  }
  for (const entry of overrides) {
    byLowerName.set(entry.name.toLowerCase(), entry);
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
 * Formats a route path safely for terminal output and evidence by redacting any query parameter values.
 */
export function redactRouteForDisplay(routePath: string): string {
  const queryIndex = routePath.indexOf('?');
  if (queryIndex === -1) {
    return sanitizeForTerminal(routePath);
  }

  const pathname = sanitizeForTerminal(routePath.slice(0, queryIndex));
  const rawQuery = routePath.slice(queryIndex + 1);
  if (rawQuery === '') {
    return pathname;
  }

  const redactedParams = rawQuery.split('&').map((segment) => {
    const eqIndex = segment.indexOf('=');
    if (eqIndex === -1) {
      return '[REDACTED]';
    }
    const key = sanitizeForTerminal(segment.slice(0, eqIndex));
    return `${key}=[REDACTED]`;
  });

  return `${pathname}?${redactedParams.join('&')}`;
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

/**
 * Normalizes and validates an explicit owned route path (preserving optional query parameters).
 */
export function normalizeOwnedRoutePath(raw: string): string {
  const trimmed = raw.trim();
  const safeDisplay = redactRouteForDisplay(trimmed);
  if (trimmed === '') {
    throw new Error('Owned route path cannot be empty.');
  }
  if (/[\r\n\0\\]/.test(trimmed)) {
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

  const queryIndex = trimmed.indexOf('?');
  const rawPath = queryIndex >= 0 ? trimmed.slice(0, queryIndex) : trimmed;
  const rawQuery = queryIndex >= 0 ? trimmed.slice(queryIndex) : '';

  const withLeadingSlash = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  let cleanPath = withLeadingSlash.replace(/\/{2,}/g, '/');
  if (cleanPath.length > 1 && cleanPath.endsWith('/')) {
    cleanPath = cleanPath.slice(0, -1);
  }

  const normalized = `${cleanPath}${rawQuery}`;
  resolveSafeProbeUrl('http://localhost', normalized);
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
    label = rawLabel.trim();
  }

  const rawHeaders = rawIdentity['headers'];
  if (!isPlainObject(rawHeaders)) {
    throw new Error(
      `Invalid "${identityKey}.headers" in auth config (${sanitizeForTerminal(sourceLabel)}): expected a non-empty object mapping header names to values.`,
    );
  }

  const headerEntries: ParsedHeaderEntry[] = [];
  for (const [headerName, headerVal] of Object.entries(rawHeaders)) {
    if (typeof headerVal !== 'string') {
      throw new Error(
        `Invalid header value for "${sanitizeForTerminal(headerName)}" in "${identityKey}.headers" (${sanitizeForTerminal(sourceLabel)}): expected a non-empty string.`,
      );
    }
    headerEntries.push(
      validateHeaderNameAndValue(headerName, headerVal, `${identityKey}.headers`),
    );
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

/**
 * Loads and validates an `--auth-config` JSON file from disk without ever exposing JSON contents or tokens in errors.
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
    const code =
      typeof readError === 'object' && readError !== null && 'code' in readError
        ? String((readError as { readonly code: unknown }).code)
        : 'READ_ERROR';
    throw new Error(
      `Unable to read auth config file "${sanitizeForTerminal(resolvedPath)}" (${sanitizeForTerminal(code)}).`,
      { cause: readError },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent) as unknown;
  } catch (parseError: unknown) {
    throw new Error(
      `Failed to parse auth config JSON at "${sanitizeForTerminal(resolvedPath)}": invalid JSON syntax.`,
      { cause: parseError },
    );
  }

  return parseAuthConfigObject(parsed, resolvedPath);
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
    const mergedHeaders = mergeHeaderEntries(fileConfig?.userA?.headers ?? {}, cliAEntries);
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
    const mergedHeaders = mergeHeaderEntries(fileConfig?.userB?.headers ?? {}, cliBEntries);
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
