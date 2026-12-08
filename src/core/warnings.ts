import { redactSecretsInText } from '../checks/browser/secret-scanner.js';
import type { AuthConfig } from '../types/auth.js';
import { redactAuthSecretsFromText } from './auth-config.js';
import { sanitizeForTerminal } from './terminal-text.js';

const QUOTED_AUTH_HEADER_RE =
  /(['"]?)\b(proxy-authorization|authorization)\1(\s*[:=]\s*)(['"])(?:\\.|(?!\4).)*\4/gi;

const UNQUOTED_AUTH_HEADER_RE =
  /(\b(?:proxy-authorization|authorization)\s*[:=]\s*)(?:(?:bearer|basic|token|apikey|digest)\s+[^\s,;)"'}\]\\&]+|[^\s,;)"'}\]\\&]+)/gi;

function scrubInlineAuthHeaders(text: string): string {
  return text
    .replace(QUOTED_AUTH_HEADER_RE, '$1$2$1$3$4[REDACTED]$4')
    .replace(UNQUOTED_AUTH_HEADER_RE, '$1[REDACTED]');
}

/**
 * Scrubs inline Authorization headers, configured auth credentials, URL userinfo/query/fragment
 * tokens, known secret signatures, and unsafe terminal control sequences from a warning line.
 */
export function scrubWarningText(message: string, auth?: AuthConfig): string {
  const withoutTrailingNewline = message.replace(/\r?\n$/, '');
  const withoutInlineAuth = scrubInlineAuthHeaders(withoutTrailingNewline);
  const withoutAuthSecrets = redactAuthSecretsFromText(withoutInlineAuth, auth);
  const withoutKnownSecrets = redactSecretsInText(withoutAuthSecrets);
  return sanitizeForTerminal(withoutKnownSecrets);
}

/** Writes a scrubbed, terminal-safe single-line warning terminated by `\n` to `process.stderr`. */
export function writeScrubbedWarning(message: string, auth?: AuthConfig): void {
  process.stderr.write(`${scrubWarningText(message, auth)}\n`);
}
