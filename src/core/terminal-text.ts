/**
 * Matches C0/C1 control characters (including ESC, used by ANSI sequences) and
 * Unicode bidi overrides/isolates that can visually reorder terminal output.
 */
const UNSAFE_TERMINAL_CHARS_RE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Escapes characters that could inject terminal control sequences into CLI output. */
export function sanitizeForTerminal(text: string): string {
  return text.replace(UNSAFE_TERMINAL_CHARS_RE, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return `\\u{${code.toString(16)}}`;
  });
}
