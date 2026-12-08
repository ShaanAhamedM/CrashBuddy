/**
 * Matches C0/C1 control characters (including ESC, used by ANSI sequences) and
 * Unicode bidi overrides/isolates that can visually reorder terminal output.
 * Horizontal tab is allowed because it cannot move the cursor or start a control sequence.
 */
const UNSAFE_TERMINAL_CHARS_RE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Escapes characters that could inject terminal control sequences into CLI output. */
export function sanitizeForTerminal(text: string): string {
  return text.replace(UNSAFE_TERMINAL_CHARS_RE, (ch) => {
    if (ch === '\t') {
      return ch;
    }
    const code = ch.codePointAt(0) ?? 0;
    return `\\u{${code.toString(16)}}`;
  });
}

/**
 * Splits multi-line text on CR/LF or LF boundaries and sanitizes each line individually
 * so legitimate multi-line proofs render without literal `\u{a}` escapes while standalone
 * `\r` line-overwrite attacks and ANSI/control sequences remain neutralized.
 */
export function sanitizeLinesForTerminal(text: string): readonly string[] {
  return text.replace(/\r\n/g, '\n').split('\n').map(sanitizeForTerminal);
}

/**
 * Collapses embedded line breaks into single spaces and sanitizes control sequences for
 * fields constrained to a single terminal display line.
 */
export function sanitizeSingleLineForTerminal(text: string): string {
  return sanitizeForTerminal(text.replace(/[\r\n]+/g, ' '));
}
