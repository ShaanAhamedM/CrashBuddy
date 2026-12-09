import type { Locator, Page } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../core/abort.js';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import { waitForNetworkIdleBounded } from '../checks/browser/launcher.js';
import { resolveSafeProbeUrl } from '../checks/http-probe.js';
import { isRouteIgnored } from '../checks/route-filter.js';
import type { Journey, JourneyStep, JourneyTarget } from '../types/journey.js';
import { installRequestGuard } from './request-guard.js';
import { renderTemplate, type TemplateValues } from './placeholders.js';
import { watchProblems, type WatchedProblem } from './problem-watch.js';

const DEFAULT_STEP_TIMEOUT_MS = 5_000;
const ABSENT_TEXT_TIMEOUT_MS = 2_000;

export interface JourneyRunInput {
  readonly journey: Journey;
  readonly baseUrl: string;
  /** A page in a fresh browser context, so this run shares no cookies with any other. */
  readonly page: Page;
  readonly values: TemplateValues;
  /** Hides secret account values in any text before it is kept (see `createSecretScrubber`). */
  readonly scrub: (text: string) => string;
  readonly ignoredRoutes?: readonly string[];
  readonly stepTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

export type JourneyOutcome =
  | {
      readonly ok: true;
      readonly durationMs: number;
      /** Errors the app showed while the journey still succeeded (a 500 behind a working screen). */
      readonly problems: readonly WatchedProblem[];
    }
  | {
      readonly ok: false;
      readonly durationMs: number;
      /** Position of the failing step, starting at 1. */
      readonly failedStep: number;
      /** Plain description of the failing step without secret values, for example `click "Save"`. */
      readonly stepLabel: string;
      readonly reason: string;
      readonly problems: readonly WatchedProblem[];
    };

/** A short, value-free description of a step for reports: `fill "Password"`, `goto /signup`. */
export function describeStep(step: JourneyStep): string {
  const targetText = (target: JourneyTarget): string =>
    target.kind === 'text' ? `"${target.text}"` : `selector ${target.selector}`;
  switch (step.action) {
    case 'goto':
      return `goto ${step.path}`;
    case 'click':
      return `click ${targetText(step.target)}`;
    case 'fill':
      return `fill ${targetText(step.target)}`;
    case 'expect':
      return `expect ${step.expectation.kind} "${step.expectation.text}"`;
    case 'wait':
      return `wait ${String(step.ms)} ms`;
  }
}

class StepFailure extends Error {}

function failStep(message: string): never {
  throw new StepFailure(message);
}

const CLICKABLE_POLL_MS = 100;

/** The field a person means: found by its label or its placeholder text. */
function locateField(page: Page, target: JourneyTarget): Locator {
  return target.kind === 'selector'
    ? page.locator(target.selector).first()
    : page.getByLabel(target.text).or(page.getByPlaceholder(target.text)).first();
}

/**
 * The thing a person means to click. A button is preferred over a link, and a link over plain
 * text, because the same words are often also a heading ("Log in" is both the title and the
 * button). Waits for the page to show a match, up to `timeoutMs`.
 */
async function locateClickable(
  page: Page,
  target: JourneyTarget,
  timeoutMs: number,
): Promise<Locator> {
  if (target.kind === 'selector') {
    return page.locator(target.selector).first();
  }
  const candidates = [
    page.getByRole('button', { name: target.text }),
    page.getByRole('link', { name: target.text }),
    page.getByText(target.text),
  ];
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    for (const candidate of candidates) {
      if ((await candidate.count()) > 0) {
        return candidate.first();
      }
    }
    if (performance.now() >= deadline) {
      return failStep('it was not found on the page.');
    }
    await page.waitForTimeout(CLICKABLE_POLL_MS);
  }
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && error.name === 'TimeoutError';
}

async function runStep(input: JourneyRunInput, step: JourneyStep, timeout: number): Promise<void> {
  const { page } = input;
  switch (step.action) {
    case 'goto': {
      if (isRouteIgnored(step.path, input.ignoredRoutes)) {
        return failStep('this address is excluded by --ignore-routes.');
      }
      const response = await page.goto(resolveSafeProbeUrl(input.baseUrl, step.path).href, {
        waitUntil: 'domcontentloaded',
        timeout,
      });
      const status = response?.status() ?? 0;
      if (status >= 400) {
        return failStep(`the page answered with HTTP ${String(status)}.`);
      }
      await waitForNetworkIdleBounded(page, 2_000);
      return;
    }
    case 'click':
      await (await locateClickable(page, step.target, timeout)).click({ timeout });
      await waitForNetworkIdleBounded(page, 2_000);
      return;
    case 'fill':
      await locateField(page, step.target).fill(renderTemplate(step.value, input.values), {
        timeout,
      });
      return;
    case 'expect': {
      const { kind, text } = step.expectation;
      if (kind === 'urlContains') {
        const wanted = renderTemplate(text, input.values);
        await page.waitForURL((url) => url.href.includes(wanted), { timeout });
        return;
      }
      const target = page.getByText(renderTemplate(text, input.values)).first();
      if (kind === 'text') {
        await target.waitFor({ state: 'visible', timeout });
      } else {
        await target.waitFor({
          state: 'hidden',
          timeout: Math.min(timeout, ABSENT_TEXT_TIMEOUT_MS),
        });
      }
      return;
    }
    case 'wait':
      await page.waitForTimeout(step.ms);
      return;
  }
}

/** What to tell the user when a step ran out of time, worded for what the step was waiting for. */
function timeoutReason(step: JourneyStep): string {
  if (step.action === 'expect') {
    switch (step.expectation.kind) {
      case 'text':
        return 'the expected text did not appear in time.';
      case 'noText':
        return 'the text was still showing.';
      case 'urlContains':
        return 'the address did not change as expected in time.';
    }
  }
  return 'it was not found, or not ready to use, in time.';
}

function failureReason(error: unknown, step: JourneyStep, scrub: (text: string) => string): string {
  if (error instanceof StepFailure) {
    return error.message;
  }
  if (isTimeout(error)) {
    return timeoutReason(step);
  }
  const firstLine = error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error';
  return sanitizeSingleLineForTerminal(scrub(firstLine)).slice(0, 200);
}

/**
 * Plays one journey step by step in `page` and says whether it worked. The first step that fails
 * ends the run. Requests that would leave the app are blocked, and secret values never appear in
 * the outcome. A cancelled run (abort signal) throws instead of returning a failure.
 */
export async function runJourney(input: JourneyRunInput): Promise<JourneyOutcome> {
  const startedAt = performance.now();
  const timeout = input.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const origin = resolveSafeProbeUrl(input.baseUrl, '/').origin;
  await installRequestGuard(input.page, origin);
  const watch = watchProblems(input.page, origin, input.ignoredRoutes);

  for (const [index, step] of input.journey.steps.entries()) {
    try {
      throwIfAborted(input.signal, 'Journey aborted.');
      await runStep(input, step, timeout);
    } catch (error: unknown) {
      const problems = watch.stop();
      if (isSignalAborted(input.signal)) {
        throw error;
      }
      return {
        ok: false,
        durationMs: performance.now() - startedAt,
        failedStep: index + 1,
        stepLabel: sanitizeSingleLineForTerminal(input.scrub(describeStep(step))),
        reason: failureReason(error, step, input.scrub),
        problems,
      };
    }
  }
  return { ok: true, durationMs: performance.now() - startedAt, problems: watch.stop() };
}
