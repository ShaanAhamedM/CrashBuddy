import type { Page } from 'playwright';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import { isRouteIgnored } from '../checks/route-filter.js';

export type ProblemKind =
  'page-error' | 'console-error' | 'server-error' | 'missing-resource' | 'request-failed';

/** Something that went wrong in the page while CrashBuddy was using it. `detail` is safe to print. */
export interface WatchedProblem {
  readonly kind: ProblemKind;
  readonly detail: string;
}

/** The distinct problem details on one line, for evidence: `500 POST /signup; seeded click crash`. */
export function summarizeProblems(problems: readonly WatchedProblem[]): string {
  return problems.map((problem) => problem.detail).join('; ');
}

export interface ProblemWatch {
  /** Stops listening and returns each distinct problem once, in the order they happened. */
  stop(): readonly WatchedProblem[];
}

const MAX_DETAIL_LENGTH = 200;
const MAX_PROBLEMS = 20;
/** Browsers ask for this on their own, so a missing one says nothing about the app. */
const BROWSER_NOISE_PATH_RE = /^\/favicon\.ico$/i;
const BROWSER_RESOURCE_ERROR_PREFIX = 'Failed to load resource';
const CANCELLED_REQUEST_ERROR = 'net::ERR_ABORTED';
const NOT_FOUND_RESOURCE_TYPES: ReadonlySet<string> = new Set(['fetch', 'xhr', 'document']);

function cleanDetail(text: string): string {
  return sanitizeSingleLineForTerminal(text).slice(0, MAX_DETAIL_LENGTH);
}

function sameOriginPath(rawUrl: string, appOrigin: string): string | undefined {
  if (!URL.canParse(rawUrl)) {
    return undefined;
  }
  const url = new URL(rawUrl);
  return url.origin === appOrigin ? url.pathname : undefined;
}

/**
 * Starts recording what goes wrong in `page`: uncaught errors, `console.error` calls, server
 * errors (5xx), missing pages or data (404) and failed requests, all from the app's own origin.
 * Start it after the page has loaded to see only what an interaction causes.
 */
export function watchProblems(
  page: Page,
  appOrigin: string,
  ignoredRoutes: readonly string[] | undefined,
): ProblemWatch {
  const problems = new Map<string, WatchedProblem>();
  const add = (kind: ProblemKind, detail: string): void => {
    const key = `${kind}|${detail}`;
    if (!problems.has(key) && problems.size < MAX_PROBLEMS) {
      problems.set(key, { kind, detail });
    }
  };
  const isIgnored = (path: string): boolean => isRouteIgnored(path, ignoredRoutes);

  const onPageError = (error: Error): void => {
    add('page-error', cleanDetail(error.message));
  };
  const onConsole = (message: { type(): string; text(): string }): void => {
    const text = message.text();
    // The browser logs this by itself for every failed request; the response and request-failed
    // handlers already report those with the method and path, so repeating it would be noise.
    if (message.type() === 'error' && !text.startsWith(BROWSER_RESOURCE_ERROR_PREFIX)) {
      add('console-error', cleanDetail(text));
    }
  };
  const onResponse = (response: {
    status(): number;
    url(): string;
    request(): { method(): string; resourceType(): string };
  }): void => {
    const path = sameOriginPath(response.url(), appOrigin);
    const status = response.status();
    if (path === undefined || isIgnored(path) || BROWSER_NOISE_PATH_RE.test(path)) {
      return;
    }
    const request = response.request();
    const text = `${String(status)} ${request.method()} ${path}`;
    if (status >= 500) {
      add('server-error', cleanDetail(text));
    } else if (
      (status === 404 || status === 410) &&
      NOT_FOUND_RESOURCE_TYPES.has(request.resourceType())
    ) {
      add('missing-resource', cleanDetail(text));
    }
  };
  const onRequestFailed = (request: {
    url(): string;
    method(): string;
    failure(): { errorText: string } | null;
  }): void => {
    const path = sameOriginPath(request.url(), appOrigin);
    const reason = request.failure()?.errorText ?? 'failed';
    if (path === undefined || isIgnored(path) || reason.includes(CANCELLED_REQUEST_ERROR)) {
      return;
    }
    add('request-failed', cleanDetail(`${request.method()} ${path} (${reason})`));
  };

  page.on('pageerror', onPageError);
  page.on('console', onConsole);
  page.on('response', onResponse);
  page.on('requestfailed', onRequestFailed);

  return {
    stop() {
      page.off('pageerror', onPageError);
      page.off('console', onConsole);
      page.off('response', onResponse);
      page.off('requestfailed', onRequestFailed);
      return Array.from(problems.values());
    },
  };
}
