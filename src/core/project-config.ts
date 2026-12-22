import { join } from 'node:path';
import { validatePort } from '../harness/port.js';
import { parseServiceConfigs, type ServiceConfig } from '../services/service-config.js';
import { readOptionalJsonFile } from './read-json-file.js';

/** Name of the optional settings file in the project root. */
export const PROJECT_CONFIG_FILE_NAME = 'crashbuddy.json';

export const DEFAULT_READY_PATH = '/';
export const DEFAULT_START_TIMEOUT_SECONDS = 60;
export const MIN_START_TIMEOUT_SECONDS = 5;
export const MAX_START_TIMEOUT_SECONDS = 300;

const KNOWN_KEYS: ReadonlySet<string> = new Set([
  'start',
  'port',
  'readyPath',
  'startTimeoutSeconds',
  'env',
  'services',
  'realAiCalls',
]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_ENV_ENTRIES = 50;
const MAX_ENV_VALUE_LENGTH = 4096;

/** Settings a project can give CrashBuddy. Every field is optional. */
export interface ProjectConfig {
  /** Command that starts the app. May contain `{port}`. Run directly, never through a shell. */
  readonly start?: string;
  /** Fixed port the app listens on. When left out CrashBuddy picks a free one and passes it on. */
  readonly port?: number;
  /** Path that answers once the app is ready. Defaults to `/`. */
  readonly readyPath?: string;
  readonly startTimeoutSeconds?: number;
  /** Extra environment variables for the started app. Values are never printed. */
  readonly env?: Readonly<Record<string, string>>;
  /** Outside services and dependencies CrashBuddy stands in for, and breaks on purpose. */
  readonly services?: readonly ServiceConfig[];
  /**
   * Lets the app call the real AI APIs during the run, which costs money. Off by default: the app
   * is pointed at CrashBuddy's AI stand-in instead.
   */
  readonly realAiCalls?: boolean;
}

export interface LoadedProjectConfig {
  readonly config: ProjectConfig;
  /** Plain-language notes such as unknown setting names. Contain no setting values. */
  readonly warnings: readonly string[];
  /** True when a config file was found and read. */
  readonly found: boolean;
}

function fail(message: string): never {
  throw new Error(`${PROJECT_CONFIG_FILE_NAME}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasControlCharacter(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** Validates already-parsed JSON. Exported for tests; `loadProjectConfig` is the normal entry. */
export function parseProjectConfig(raw: unknown): LoadedProjectConfig {
  if (!isRecord(raw)) {
    return fail('the file must contain one JSON object, for example {"start": "npm run dev"}.');
  }
  const warnings: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      warnings.push(
        `${PROJECT_CONFIG_FILE_NAME}: unknown setting "${key.slice(0, 40)}" was ignored.`,
      );
    }
  }

  let start: string | undefined;
  if (raw['start'] !== undefined) {
    const value = raw['start'];
    if (typeof value !== 'string' || value.trim() === '') {
      return fail('"start" must be a non-empty text such as "npm run dev".');
    }
    if (hasControlCharacter(value)) {
      return fail('"start" must be a single line.');
    }
    start = value.trim();
  }

  let port: number | undefined;
  if (raw['port'] !== undefined) {
    const value = raw['port'];
    if (typeof value !== 'number') {
      return fail('"port" must be a number between 1 and 65535.');
    }
    try {
      validatePort(value);
    } catch {
      return fail('"port" must be a whole number between 1 and 65535.');
    }
    port = value;
  }

  let readyPath: string | undefined;
  if (raw['readyPath'] !== undefined) {
    const value = raw['readyPath'];
    if (
      typeof value !== 'string' ||
      !value.startsWith('/') ||
      value.startsWith('//') ||
      /\s/.test(value) ||
      hasControlCharacter(value) ||
      value.length > 200
    ) {
      return fail('"readyPath" must be a path that starts with a single "/", such as "/health".');
    }
    readyPath = value;
  }

  let startTimeoutSeconds: number | undefined;
  if (raw['startTimeoutSeconds'] !== undefined) {
    const value = raw['startTimeoutSeconds'];
    if (
      typeof value !== 'number' ||
      !Number.isFinite(value) ||
      value < MIN_START_TIMEOUT_SECONDS ||
      value > MAX_START_TIMEOUT_SECONDS
    ) {
      return fail(
        `"startTimeoutSeconds" must be a number between ${String(MIN_START_TIMEOUT_SECONDS)} and ${String(MAX_START_TIMEOUT_SECONDS)}.`,
      );
    }
    startTimeoutSeconds = value;
  }

  let env: Record<string, string> | undefined;
  if (raw['env'] !== undefined) {
    const value = raw['env'];
    if (!isRecord(value)) {
      return fail('"env" must be an object of text values, for example {"DEBUG": "0"}.');
    }
    const entries = Object.entries(value);
    if (entries.length > MAX_ENV_ENTRIES) {
      return fail(`"env" can hold at most ${String(MAX_ENV_ENTRIES)} variables.`);
    }
    env = {};
    for (const [name, entry] of entries) {
      if (!ENV_NAME_RE.test(name)) {
        return fail('every "env" name must be letters, digits and underscores.');
      }
      if (
        typeof entry !== 'string' ||
        entry.length > MAX_ENV_VALUE_LENGTH ||
        entry.includes('\0')
      ) {
        return fail(`"env" value for ${name} must be text.`);
      }
      env[name] = entry;
    }
  }

  let services: readonly ServiceConfig[] | undefined;
  if (raw['services'] !== undefined) {
    const parsed = parseServiceConfigs(raw['services'], fail);
    services = parsed.services;
    for (const note of parsed.warnings) {
      warnings.push(`${PROJECT_CONFIG_FILE_NAME}: ${note}`);
    }
  }

  const realAiCalls = raw['realAiCalls'];
  if (realAiCalls !== undefined && typeof realAiCalls !== 'boolean') {
    return fail('"realAiCalls" must be true or false.');
  }

  const config: ProjectConfig = {
    ...(start !== undefined ? { start } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(readyPath !== undefined ? { readyPath } : {}),
    ...(startTimeoutSeconds !== undefined ? { startTimeoutSeconds } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(services !== undefined ? { services } : {}),
    ...(realAiCalls !== undefined ? { realAiCalls } : {}),
  };
  return { config, warnings, found: true };
}

/**
 * Reads `crashbuddy.json` from the project root. A missing file is fine and gives an empty config.
 * A broken file throws an error that says what to fix, because silently ignoring a start command
 * the user wrote would be worse than stopping.
 */
export async function loadProjectConfig(rootDir: string): Promise<LoadedProjectConfig> {
  const file = await readOptionalJsonFile(
    join(rootDir, PROJECT_CONFIG_FILE_NAME),
    PROJECT_CONFIG_FILE_NAME,
  );
  if (!file.found) {
    return { config: {}, warnings: [], found: false };
  }
  return parseProjectConfig(file.value);
}

const SHELL_OPERATOR_RE = /&&|\|\||[;|<>`]|\$\(/;

/**
 * Splits a start command into the program and its arguments, understanding single and double
 * quotes. Shell features (`&&`, pipes, redirects, variables-in-front) are refused on purpose,
 * because the command is run directly and never through a shell. Put those in a script instead.
 */
export function splitStartCommand(command: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let hasToken = false;

  for (const char of command) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      hasToken = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (hasToken) {
        parts.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    if (SHELL_OPERATOR_RE.test(char) || char === '&') {
      throw new Error(
        `The start command uses a shell feature ("${char}"). CrashBuddy runs it directly, so put the steps in a script (for example an npm script) and use that as the start command.`,
      );
    }
    current += char;
    hasToken = true;
  }
  if (quote !== undefined) {
    throw new Error('The start command has a quote that is never closed.');
  }
  if (hasToken) {
    parts.push(current);
  }
  if (parts.length === 0) {
    throw new Error('The start command is empty.');
  }
  const first = parts[0] ?? '';
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) {
    throw new Error(
      'The start command begins with NAME=value. Put environment variables in the "env" setting instead.',
    );
  }
  if (command.includes('$(') || /\$\{?[A-Za-z_]/.test(command)) {
    throw new Error(
      'The start command uses a $variable, which only a shell would fill in. Use the "env" setting or a script instead.',
    );
  }
  return parts;
}
