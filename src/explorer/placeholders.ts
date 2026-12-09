import { randomBytes } from 'node:crypto';
import type { TestAccountTemplate } from '../types/journey.js';

/** The reserved placeholder that becomes a short random token, so every run can use fresh emails. */
export const UNIQUE_PLACEHOLDER = 'unique';

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g;
const ENV_PREFIX = 'env:';
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Secrets shorter than this are not scrubbed from text, to avoid blanking ordinary words. */
const MIN_SCRUBBED_SECRET_LENGTH = 4;

/** Accounts after `env:` values were replaced by the real values. Never print these. */
export type ResolvedAccounts = Readonly<Record<string, TestAccountTemplate>>;

/** Names used inside `{{ }}` in `text`, in order of appearance (for example `userA.email`). */
export function findPlaceholders(text: string): readonly string[] {
  return Array.from(text.matchAll(PLACEHOLDER_RE), (match) => match[1] ?? '');
}

/**
 * Replaces `env:NAME` values with the variable's value. A missing variable stops the run with a
 * message that names the variable (never a value), so the user knows what to set.
 */
export function resolveAccounts(
  accounts: Readonly<Record<string, TestAccountTemplate>>,
  env: NodeJS.ProcessEnv,
): ResolvedAccounts {
  const resolved: Record<string, TestAccountTemplate> = {};
  for (const [accountName, fields] of Object.entries(accounts)) {
    const resolvedFields: Record<string, string> = {};
    for (const [fieldName, rawValue] of Object.entries(fields)) {
      if (!rawValue.startsWith(ENV_PREFIX)) {
        resolvedFields[fieldName] = rawValue;
        continue;
      }
      const variable = rawValue.slice(ENV_PREFIX.length);
      const value = ENV_NAME_RE.test(variable) ? env[variable] : undefined;
      if (value === undefined || value === '') {
        throw new Error(
          `crashbuddy.journeys.json: account "${accountName}" field "${fieldName}" reads the environment variable ${variable}, but it is not set. Set it before running (for example in your terminal or CI secrets).`,
        );
      }
      resolvedFields[fieldName] = value;
    }
    resolved[accountName] = resolvedFields;
  }
  return resolved;
}

/** A fresh short token for `{{unique}}`. Lower-case hex, safe inside emails and usernames. */
export function createUniqueToken(): string {
  return randomBytes(4).toString('hex');
}

export interface TemplateValues {
  readonly accounts: ResolvedAccounts;
  readonly unique: string;
}

/** Fills every `{{...}}` in `template`. An unknown name throws, naming the placeholder only. */
export function renderTemplate(template: string, values: TemplateValues): string {
  return template.replace(PLACEHOLDER_RE, (_whole, name: string) => {
    if (name === UNIQUE_PLACEHOLDER) {
      return values.unique;
    }
    const [accountName, fieldName, ...rest] = name.split('.');
    const value =
      accountName !== undefined && fieldName !== undefined && rest.length === 0
        ? values.accounts[accountName]?.[fieldName]
        : undefined;
    if (value === undefined) {
      throw new Error(`The placeholder {{${name}}} does not match any account field.`);
    }
    return value;
  });
}

/**
 * Builds a function that hides secret account values in any text before it is shown. Longer
 * secrets are replaced first so a secret that contains another one is fully hidden.
 */
export function createSecretScrubber(accounts: ResolvedAccounts): (text: string) => string {
  const secrets = new Set<string>();
  for (const fields of Object.values(accounts)) {
    for (const value of Object.values(fields)) {
      if (value.length >= MIN_SCRUBBED_SECRET_LENGTH) {
        secrets.add(value);
      }
    }
  }
  const ordered = Array.from(secrets).sort((a, b) => b.length - a.length);
  return (text) =>
    ordered.reduce((current, secret) => current.split(secret).join('[hidden]'), text);
}
