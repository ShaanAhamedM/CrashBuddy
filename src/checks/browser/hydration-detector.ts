const READABLE_HYDRATION_PATTERNS: readonly RegExp[] = [
  /hydration failed/i,
  /a tree hydrated but some attributes/i,
  /server rendered html didn't match/i,
  /text content does not match/i,
  /did not match\.\s*server:/i,
  /there was an error while hydrating/i,
  /hydrating this suspense boundary/i,
  /react hydration error/i,
  /\bhydration error\b/i,
];

// React 18/19 production builds minify hydration mismatch & Suspense hydration messages
// to error codes #418, #419, #421, #422, #423, and #425.
const REACT_MINIFIED_HYDRATION_PATTERNS: readonly RegExp[] = [
  /minified react error #(?:418|419|421|422|423|425)\b/i,
  /(?:https?:\/\/)?(?:reactjs\.org|react\.dev)\/errors\/(?:418|419|421|422|423|425)(?:\b|[?#/])/i,
];

/**
 * Returns true when a console or runtime error text indicates a React hydration mismatch.
 */
export function isHydrationMismatchMessage(message: string): boolean {
  for (const pattern of READABLE_HYDRATION_PATTERNS) {
    if (pattern.test(message)) {
      return true;
    }
  }
  for (const pattern of REACT_MINIFIED_HYDRATION_PATTERNS) {
    if (pattern.test(message)) {
      return true;
    }
  }
  return false;
}
