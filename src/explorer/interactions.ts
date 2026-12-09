import type { Page } from 'playwright';
import { sanitizeSingleLineForTerminal } from '../core/terminal-text.js';
import { waitForNetworkIdleBounded } from '../checks/browser/launcher.js';
import { fakeValueFor } from './fake-data.js';
import { markedSelector, type SnapshotButton, type SnapshotForm } from './page-snapshot.js';
import { isRiskyLabel, isRiskyPath } from '../harness/risky-actions.js';

const ACTION_TIMEOUT_MS = 3_000;
const FIELD_TIMEOUT_MS = 2_000;
const SETTLE_AFTER_ACTION_MS = 300;
const SETTLE_NETWORK_MS = 2_000;

/** Why a button or form was left alone. Shown to the user, so it is plain language. */
export type SkipReason = string;

export type ClickOutcome =
  { readonly kind: 'clicked' } | { readonly kind: 'skipped'; readonly reason: SkipReason };

export type FormOutcome =
  | { readonly kind: 'submitted'; readonly fieldsFilled: number }
  | { readonly kind: 'skipped'; readonly reason: SkipReason };

async function settle(page: Page): Promise<void> {
  await waitForNetworkIdleBounded(page, SETTLE_NETWORK_MS);
  await page.waitForTimeout(SETTLE_AFTER_ACTION_MS);
}

function isElementGoneError(error: unknown): boolean {
  // Playwright reports "element is not visible / detached" when the page re-rendered under us.
  return (
    error instanceof Error &&
    /timeout|detached|not visible|not attached|intercepts pointer/i.test(error.message)
  );
}

/** Clicks a button found by `capturePageSnapshot`. Risky buttons are never clicked. */
export async function clickButton(page: Page, button: SnapshotButton): Promise<ClickOutcome> {
  if (isRiskyLabel(button.label)) {
    return { kind: 'skipped', reason: 'its label suggests it changes or removes something' };
  }
  try {
    await page.locator(markedSelector(button.id)).click({ timeout: ACTION_TIMEOUT_MS });
  } catch (error: unknown) {
    if (isElementGoneError(error)) {
      return { kind: 'skipped', reason: 'it could not be clicked like a person would' };
    }
    throw error;
  }
  await settle(page);
  return { kind: 'clicked' };
}

/** The reason a form must not be submitted, or undefined when it is fine to try. */
export function formSkipReason(form: SnapshotForm): SkipReason | undefined {
  if (form.fields.some((field) => field.info.type === 'password')) {
    return 'it asks for a password, which is only filled from a test account';
  }
  if (isRiskyLabel(form.submitLabel) || isRiskyPath(form.action)) {
    return 'its submit button or address suggests it changes or removes something';
  }
  if (form.submitLabel === '' && form.fields.every((field) => field.info.type === 'hidden')) {
    return 'it has nothing a person could fill or submit';
  }
  return undefined;
}

/**
 * Fills a form with fake data and submits it. Skips (and says why) when a required field cannot
 * be filled with fake data, or the form is one the explorer must not touch.
 */
export async function submitForm(
  page: Page,
  form: SnapshotForm,
  sequence: number,
): Promise<FormOutcome> {
  const skipReason = formSkipReason(form);
  if (skipReason !== undefined) {
    return { kind: 'skipped', reason: skipReason };
  }

  const fillable: { readonly id: string; readonly action: () => Promise<void> }[] = [];
  const checkedRadioGroups = new Set<string>();
  for (const field of form.fields) {
    const value = fakeValueFor(field.info, sequence);
    const locator = page.locator(markedSelector(field.id));
    if (value.kind === 'skip') {
      if (field.info.required && field.info.type !== 'hidden') {
        return {
          kind: 'skipped',
          reason: `a required field cannot be filled with fake data (${value.reason})`,
        };
      }
      continue;
    }
    if (value.kind === 'check') {
      if (field.info.type === 'radio') {
        if (checkedRadioGroups.has(field.info.name)) {
          continue;
        }
        checkedRadioGroups.add(field.info.name);
      }
      fillable.push({ id: field.id, action: () => locator.check({ timeout: FIELD_TIMEOUT_MS }) });
    } else if (value.kind === 'option') {
      const option = value.value;
      fillable.push({
        id: field.id,
        action: async () => {
          await locator.selectOption(option, { timeout: FIELD_TIMEOUT_MS });
        },
      });
    } else {
      const text = value.value;
      fillable.push({
        id: field.id,
        action: () => locator.fill(text, { timeout: FIELD_TIMEOUT_MS }),
      });
    }
  }

  let filled = 0;
  for (const step of fillable) {
    try {
      await step.action();
      filled += 1;
    } catch (error: unknown) {
      if (!isElementGoneError(error)) {
        throw error;
      }
    }
  }

  const formLocator = page.locator(markedSelector(form.id));
  const submit = formLocator
    .locator('button[type="submit"], input[type="submit"], button:not([type])')
    .first();
  try {
    await submit.click({ timeout: ACTION_TIMEOUT_MS });
  } catch (error: unknown) {
    if (!isElementGoneError(error)) {
      throw error;
    }
    return { kind: 'skipped', reason: 'its submit button could not be clicked' };
  }
  await settle(page);
  return { kind: 'submitted', fieldsFilled: filled };
}

/** Short printable name of a form for reports: its address when it has one, else its position. */
export function describeForm(form: SnapshotForm): string {
  const action = form.action.trim();
  return sanitizeSingleLineForTerminal(action === '' ? `form ${form.id}` : `form to ${action}`);
}
