/** What the browser is about to request, as far as the guard needs to know. */
export interface OutgoingRequest {
  readonly url: string;
  readonly method: string;
  /** True when the request loads a whole page (a click on a link, a form submit, a redirect). */
  readonly isNavigation: boolean;
}

const ALWAYS_ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['data:', 'blob:', 'about:']);
const READ_ONLY_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Decides whether a request made while exploring must be blocked so the explorer never acts on
 * anything but the user's own app:
 * - requests to the app itself are always allowed;
 * - read-only requests for page resources (fonts, scripts from a CDN) are allowed, because
 *   blocking them would break the page and create false alarms;
 * - leaving the site (a navigation to another origin) and any write to another origin (a POST
 *   to a payment or analytics service) are blocked.
 */
export function shouldBlockRequest(request: OutgoingRequest, appOrigin: string): boolean {
  if (!URL.canParse(request.url)) {
    return true;
  }
  const url = new URL(request.url);
  if (ALWAYS_ALLOWED_PROTOCOLS.has(url.protocol) || url.origin === appOrigin) {
    return false;
  }
  if (request.isNavigation) {
    return true;
  }
  return !READ_ONLY_METHODS.has(request.method.toUpperCase());
}
