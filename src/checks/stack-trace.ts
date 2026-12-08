/**
 * Matches leaked JavaScript error names, internal Next.js/webpack/node_modules paths,
 * and V8 stack trace frames in HTTP response bodies.
 */
export const STACK_TRACE_MARKER_RE =
  /\b(?:SyntaxError|TypeError|ReferenceError|RangeError|URIError|EvalError|AggregateError)\b|node_modules[\\/]|[\\/]\.next[\\/]server[\\/]|webpack-internal:\/\/|(?:\r?\n|\\n)\s+at\s+(?:[^\r\n]+:\d+:\d+\)?|\S+\s+\((?:<anonymous>|native)\))/;

/**
 * Matches strong stack trace markers only: real V8 `at fn (file:line:col)` frames,
 * `node_modules` paths, `.next/server` paths, and `webpack-internal` module paths.
 */
export const STRONG_STACK_TRACE_MARKER_RE =
  /node_modules[\\/]|(?:^|[\s"'([\\/])\.next[\\/]server[\\/]|webpack-internal:\/\/|(?:\r?\n|\\n)\s+at\s+(?:[^\r\n]+:\d+:\d+\)?|\S+\s+\((?:<anonymous>|native)\))|\bat\s+(?:async\s+)?[A-Za-z_$][\w$.<>]*\s+\([^\r\n()]*[A-Za-z/\\.][^\r\n()]*:\d+:\d+\)/;
