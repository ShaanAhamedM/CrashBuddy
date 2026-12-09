import { join } from 'node:path';
import { readOptionalJsonFile } from '../core/read-json-file.js';
import { hasControlChar } from '../core/text-guards.js';
import type {
  Journey,
  JourneyExpectation,
  JourneyFile,
  JourneyStep,
  JourneyTarget,
  TestAccountTemplate,
} from '../types/journey.js';
import { findPlaceholders, UNIQUE_PLACEHOLDER } from './placeholders.js';

/** Name of the optional journeys file in the project root. */
export const JOURNEY_FILE_NAME = 'crashbuddy.journeys.json';

export const MAX_JOURNEYS = 20;
export const MAX_STEPS_PER_JOURNEY = 40;
export const MAX_ACCOUNTS = 10;
export const MAX_ACCOUNT_FIELDS = 10;
export const MAX_WAIT_MS = 5_000;
export const MIN_VISITORS = 2;
export const MAX_VISITORS = 20;
export const DEFAULT_VISITORS = 5;

const MAX_NAME_LENGTH = 80;
const MAX_TEXT_LENGTH = 300;
const MAX_VALUE_LENGTH = 500;
const MAX_PATH_LENGTH = 300;
const IDENTIFIER_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const KNOWN_TOP_LEVEL_KEYS: ReadonlySet<string> = new Set(['accounts', 'journeys', 'loginJourney']);

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(where: string, message: string): never {
  throw new Error(`${JOURNEY_FILE_NAME}: ${where}${message}`);
}

/** Reads a required, single-line text property with a length limit. */
function requireText(record: Json, key: string, where: string, maxLength: number): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    return fail(where, `"${key}" must be a non-empty text.`);
  }
  if (hasControlChar(value)) {
    return fail(where, `"${key}" must be a single line of plain text.`);
  }
  if (value.length > maxLength) {
    return fail(where, `"${key}" is longer than ${String(maxLength)} characters.`);
  }
  return value;
}

function rejectUnknownKeys(record: Json, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      fail(where, `unknown property "${key.slice(0, 40)}". Allowed: ${allowed.join(', ')}.`);
    }
  }
}

function parseAccounts(raw: unknown): Readonly<Record<string, TestAccountTemplate>> {
  if (raw === undefined) {
    return {};
  }
  if (!isRecord(raw)) {
    return fail('', '"accounts" must be an object such as {"userA": {"email": "..."}}.');
  }
  const entries = Object.entries(raw);
  if (entries.length > MAX_ACCOUNTS) {
    return fail('', `"accounts" can hold at most ${String(MAX_ACCOUNTS)} accounts.`);
  }
  const accounts: Record<string, TestAccountTemplate> = {};
  for (const [name, fields] of entries) {
    const where = `account "${name.slice(0, 40)}": `;
    if (!IDENTIFIER_RE.test(name) || name === UNIQUE_PLACEHOLDER) {
      return fail(
        where,
        `the name must be letters, digits and underscores, start with a letter, and not be "${UNIQUE_PLACEHOLDER}".`,
      );
    }
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      return fail(where, 'it must be an object with at least one field, such as "email".');
    }
    if (Object.keys(fields).length > MAX_ACCOUNT_FIELDS) {
      return fail(where, `it can hold at most ${String(MAX_ACCOUNT_FIELDS)} fields.`);
    }
    const parsedFields: Record<string, string> = {};
    for (const key of Object.keys(fields)) {
      if (!IDENTIFIER_RE.test(key)) {
        return fail(where, `the field name "${key.slice(0, 40)}" is not allowed.`);
      }
      parsedFields[key] = requireText(fields, key, where, MAX_VALUE_LENGTH);
    }
    accounts[name] = parsedFields;
  }
  return accounts;
}

/** Checks that every `{{name}}` in `text` is `unique` or an account field that was declared. */
function checkPlaceholders(
  text: string,
  accounts: Readonly<Record<string, TestAccountTemplate>>,
  where: string,
): void {
  for (const name of findPlaceholders(text)) {
    if (name === UNIQUE_PLACEHOLDER) {
      continue;
    }
    const [accountName, fieldName, ...rest] = name.split('.');
    const known =
      rest.length === 0 &&
      accountName !== undefined &&
      fieldName !== undefined &&
      accounts[accountName]?.[fieldName] !== undefined;
    if (!known) {
      fail(
        where,
        `{{${name}}} does not match "unique" or a field of a declared account (use {{account.field}}).`,
      );
    }
  }
}

function parseTarget(step: Json, where: string): JourneyTarget {
  const hasTarget = step['target'] !== undefined;
  const hasSelector = step['selector'] !== undefined;
  if (hasTarget === hasSelector) {
    return fail(where, 'give exactly one of "target" (what a person sees) or "selector" (CSS).');
  }
  return hasTarget
    ? { kind: 'text', text: requireText(step, 'target', where, MAX_TEXT_LENGTH) }
    : { kind: 'selector', selector: requireText(step, 'selector', where, MAX_TEXT_LENGTH) };
}

function parseExpectation(step: Json, where: string): JourneyExpectation {
  const kinds = ['text', 'noText', 'urlContains'] as const;
  const present = kinds.filter((kind) => step[kind] !== undefined);
  const kind = present[0];
  if (present.length !== 1 || kind === undefined) {
    return fail(where, 'an "expect" step needs exactly one of "text", "noText" or "urlContains".');
  }
  return { kind, text: requireText(step, kind, where, MAX_TEXT_LENGTH) };
}

function parseGotoPath(step: Json, where: string): string {
  const path = requireText(step, 'path', where, MAX_PATH_LENGTH);
  if (!path.startsWith('/') || path.startsWith('//') || /\s/.test(path) || path.includes('\\')) {
    return fail(where, '"path" must start with a single "/", such as "/signup".');
  }
  return path;
}

function parseWaitMs(step: Json, where: string): number {
  const ms = step['ms'];
  if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < 1 || ms > MAX_WAIT_MS) {
    return fail(where, `"ms" must be a whole number between 1 and ${String(MAX_WAIT_MS)}.`);
  }
  return ms;
}

function parseStep(
  raw: unknown,
  accounts: Readonly<Record<string, TestAccountTemplate>>,
  where: string,
): JourneyStep {
  if (!isRecord(raw)) {
    return fail(where, 'a step must be an object such as {"action": "click", "target": "Save"}.');
  }
  const action = raw['action'];
  switch (action) {
    case 'goto':
      rejectUnknownKeys(raw, ['action', 'path'], where);
      return { action, path: parseGotoPath(raw, where) };
    case 'click':
      rejectUnknownKeys(raw, ['action', 'target', 'selector'], where);
      return { action, target: parseTarget(raw, where) };
    case 'fill': {
      rejectUnknownKeys(raw, ['action', 'target', 'selector', 'value'], where);
      const value = requireText(raw, 'value', where, MAX_VALUE_LENGTH);
      checkPlaceholders(value, accounts, where);
      return { action, target: parseTarget(raw, where), value };
    }
    case 'expect': {
      rejectUnknownKeys(raw, ['action', 'text', 'noText', 'urlContains'], where);
      const expectation = parseExpectation(raw, where);
      checkPlaceholders(expectation.text, accounts, where);
      return { action, expectation };
    }
    case 'wait':
      rejectUnknownKeys(raw, ['action', 'ms'], where);
      return { action, ms: parseWaitMs(raw, where) };
    default:
      return fail(where, 'the "action" must be one of goto, click, fill, expect, wait.');
  }
}

function parseVisitors(journey: Json, where: string): number | undefined {
  const visitors = journey['visitors'];
  if (visitors === undefined) {
    return undefined;
  }
  if (
    typeof visitors !== 'number' ||
    !Number.isInteger(visitors) ||
    visitors < MIN_VISITORS ||
    visitors > MAX_VISITORS
  ) {
    return fail(
      where,
      `"visitors" must be a whole number between ${String(MIN_VISITORS)} and ${String(MAX_VISITORS)}.`,
    );
  }
  return visitors;
}

function parseJourney(
  raw: unknown,
  accounts: Readonly<Record<string, TestAccountTemplate>>,
  index: number,
): Journey {
  const label = `journey ${String(index + 1)}`;
  if (!isRecord(raw)) {
    return fail(`${label}: `, 'it must be an object with a "name" and "steps".');
  }
  rejectUnknownKeys(raw, ['name', 'steps', 'visitors'], `${label}: `);
  const name = requireText(raw, 'name', `${label}: `, MAX_NAME_LENGTH);
  const where = `journey ${String(index + 1)} ("${name}"): `;
  const rawSteps = raw['steps'];
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
    return fail(where, '"steps" must be a list with at least one step.');
  }
  if (rawSteps.length > MAX_STEPS_PER_JOURNEY) {
    return fail(where, `a journey can have at most ${String(MAX_STEPS_PER_JOURNEY)} steps.`);
  }
  const steps = rawSteps.map((step: unknown, stepIndex) =>
    parseStep(step, accounts, `${where}step ${String(stepIndex + 1)}: `),
  );
  const visitors = parseVisitors(raw, where);
  return { name, steps, ...(visitors !== undefined ? { visitors } : {}) };
}

function parseLoginJourney(file: Json, journeyNames: ReadonlySet<string>): string | undefined {
  const name = file['loginJourney'];
  if (name === undefined) {
    return undefined;
  }
  if (typeof name !== 'string' || !journeyNames.has(name)) {
    return fail('', '"loginJourney" must be the name of one of the journeys in the file.');
  }
  return name;
}

/** Validates already-parsed JSON. Exported for tests; `loadJourneyFile` is the normal entry. */
export function parseJourneyFile(raw: unknown): JourneyFile {
  if (!isRecord(raw)) {
    return fail('', 'the file must contain one JSON object with a "journeys" list.');
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_TOP_LEVEL_KEYS.has(key)) {
      fail('', `unknown setting "${key.slice(0, 40)}". Allowed: accounts, journeys, loginJourney.`);
    }
  }
  const accounts = parseAccounts(raw['accounts']);
  const rawJourneys = raw['journeys'];
  if (!Array.isArray(rawJourneys) || rawJourneys.length === 0) {
    return fail('', '"journeys" must be a list with at least one journey.');
  }
  if (rawJourneys.length > MAX_JOURNEYS) {
    return fail('', `at most ${String(MAX_JOURNEYS)} journeys are allowed.`);
  }
  const journeys = rawJourneys.map((journey: unknown, index) =>
    parseJourney(journey, accounts, index),
  );
  const names = new Set<string>();
  for (const journey of journeys) {
    if (names.has(journey.name)) {
      return fail('', `two journeys are both named "${journey.name}". Give each a different name.`);
    }
    names.add(journey.name);
  }
  const loginJourney = parseLoginJourney(raw, names);
  return { accounts, journeys, ...(loginJourney !== undefined ? { loginJourney } : {}) };
}

/** Reads `crashbuddy.journeys.json` from the project root. `undefined` means there is no file. */
export async function loadJourneyFile(rootDir: string): Promise<JourneyFile | undefined> {
  const file = await readOptionalJsonFile(join(rootDir, JOURNEY_FILE_NAME), JOURNEY_FILE_NAME);
  return file.found ? parseJourneyFile(file.value) : undefined;
}
