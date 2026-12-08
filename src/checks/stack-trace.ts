/**
 * Matches leaked JavaScript error names, internal Next.js/webpack/node_modules paths,
 * and V8 stack trace frames in HTTP response bodies.
 */
export const STACK_TRACE_MARKER_RE =
  /\b(?:SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError)\b|node_modules[\\/]|[\\/]\.next[\\/]server[\\/]|webpack-internal:\/\/|(?:\r?\n|\\n)\s+at\s+(?:[^\r\n]+:\d+:\d+\)?|\S+\s+\((?:<anonymous>|native)\))/;
