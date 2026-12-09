const ERROR_LINE_RE =
  /error|exception|fail|cannot|can't|not found|denied|invalid|unexpected|refused|in use/i;
const MAX_OUTPUT_LINE_LENGTH = 200;

/**
 * Turns the multi-line message of a failed start (a headline, then "Recent stderr:" and the app's
 * last output) into one readable line: the headline plus the most telling line of output. Warnings
 * are single-line, and the full output is rarely needed to see what went wrong.
 */
export function summarizeStartFailure(message: string): string {
  const lines = message
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
  const headline = (lines[0] ?? 'The app did not start.').replace(/\.$/, '');
  const markerIndex = lines.indexOf('Recent stderr:');
  const output = markerIndex === -1 ? [] : lines.slice(markerIndex + 1);
  const telling = [...output].reverse().find((line) => ERROR_LINE_RE.test(line)) ?? output.at(-1);
  return telling === undefined
    ? `${headline}.`
    : `${headline}. Last output: ${telling.slice(0, MAX_OUTPUT_LINE_LENGTH)}`;
}
