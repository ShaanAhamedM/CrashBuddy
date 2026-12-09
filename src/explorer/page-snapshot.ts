import type { Page } from 'playwright';
import type { FormFieldInfo } from './fake-data.js';

/** Name of the attribute CrashBuddy sets on the elements it may act on, so it can find them again. */
export const MARK_ATTRIBUTE = 'data-crashbuddy-id';

export interface SnapshotButton {
  /** Value of the mark attribute, for example `b2`. */
  readonly id: string;
  /** What a person reads on it: visible text, aria-label, value or tooltip. */
  readonly label: string;
}

export interface SnapshotField {
  readonly id: string;
  readonly info: FormFieldInfo;
}

export interface SnapshotForm {
  readonly id: string;
  /** The `action` attribute as written (may be empty or relative). */
  readonly action: string;
  readonly method: string;
  readonly fields: readonly SnapshotField[];
  /** Label of the form's submit button, or '' when it has none. */
  readonly submitLabel: string;
}

/** What a page offers a visitor to do, taken in one pass. */
export interface PageSnapshot {
  /** Absolute link targets, in page order, without duplicates. */
  readonly links: readonly string[];
  /** Buttons that are not part of a form. */
  readonly buttons: readonly SnapshotButton[];
  readonly forms: readonly SnapshotForm[];
}

export interface SnapshotLimits {
  readonly maxLinks: number;
  readonly maxButtons: number;
  readonly maxForms: number;
  readonly maxFieldsPerForm: number;
}

/** The small part of the browser's DOM that the in-page function uses (this project has no DOM types). */
interface DomNode {
  readonly tagName: string;
  readonly id: string;
  readonly textContent: string | null;
  readonly innerText?: string;
  readonly href?: string;
  readonly value?: string;
  readonly type?: string;
  readonly name?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly maxLength?: number;
  readonly labels?: Iterable<{ readonly textContent: string | null }> | null;
  readonly options?: Iterable<{ readonly value: string }>;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  closest(selector: string): DomNode | null;
  querySelectorAll(selector: string): Iterable<DomNode>;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
}

/** A {@link FormFieldInfo} while the in-page function is still filling it in. */
type FieldInfoDraft = { -readonly [Key in keyof FormFieldInfo]: FormFieldInfo[Key] };

interface DomRoot {
  readonly document?: { querySelectorAll(selector: string): Iterable<DomNode> };
}

/**
 * Takes a snapshot of the page and marks every button, form and field it lists with
 * {@link MARK_ATTRIBUTE}, so a later step can find the same element with a plain selector. The
 * marks are numbered in page order, so the same page gives the same ids after a reload.
 */
export async function capturePageSnapshot(
  page: Page,
  limits: SnapshotLimits,
): Promise<PageSnapshot> {
  return page.evaluate(
    ({ mark, limit }) => {
      function isDomRoot(value: unknown): value is DomRoot {
        return typeof value === 'object' && value !== null && 'document' in value;
      }
      const root: unknown = globalThis;
      const empty = { links: [], buttons: [], forms: [] };
      if (!isDomRoot(root) || root.document === undefined) {
        return empty;
      }
      const doc = root.document;

      function isVisible(node: DomNode): boolean {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && node.getAttribute('aria-hidden') !== 'true';
      }
      function clean(text: string | null | undefined): string {
        return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
      }
      function labelOf(node: DomNode): string {
        return (
          clean(node.getAttribute('aria-label')) ||
          clean(node.innerText) ||
          clean(node.value) ||
          clean(node.getAttribute('title'))
        );
      }
      function fieldLabelOf(node: DomNode): string {
        const aria = clean(node.getAttribute('aria-label'));
        if (aria !== '') {
          return aria;
        }
        const parts: string[] = [];
        for (const label of node.labels ?? []) {
          parts.push(clean(label.textContent));
        }
        return parts.join(' ').trim();
      }

      const links: string[] = [];
      const seenLinks = new Set<string>();
      for (const anchor of doc.querySelectorAll('a[href]')) {
        const href = anchor.href;
        if (typeof href === 'string' && href !== '' && !seenLinks.has(href)) {
          seenLinks.add(href);
          links.push(href);
          if (links.length >= limit.maxLinks) {
            break;
          }
        }
      }

      const buttons: { id: string; label: string }[] = [];
      for (const node of doc.querySelectorAll('button, [role="button"], input[type="button"]')) {
        if (buttons.length >= limit.maxButtons) {
          break;
        }
        // A <button> outside a form has no form to submit, even though its `type` property
        // defaults to "submit", so only an explicit attribute counts here.
        const type = (node.getAttribute('type') ?? '').toLowerCase();
        if (
          node.closest('form') !== null ||
          type === 'submit' ||
          type === 'reset' ||
          node.disabled === true ||
          !isVisible(node)
        ) {
          continue;
        }
        const id = `b${String(buttons.length)}`;
        node.setAttribute(mark, id);
        buttons.push({ id, label: labelOf(node) });
      }

      const forms: {
        id: string;
        action: string;
        method: string;
        submitLabel: string;
        fields: { id: string; info: FieldInfoDraft }[];
      }[] = [];
      let formIndex = 0;
      for (const form of doc.querySelectorAll('form')) {
        if (forms.length >= limit.maxForms) {
          break;
        }
        const formId = `f${String(formIndex)}`;
        formIndex += 1;
        if (!isVisible(form)) {
          continue;
        }
        form.setAttribute(mark, formId);
        const fields: { id: string; info: FieldInfoDraft }[] = [];
        for (const node of form.querySelectorAll('input, textarea, select')) {
          if (fields.length >= limit.maxFieldsPerForm) {
            break;
          }
          const tag = node.tagName.toLowerCase();
          const type =
            tag === 'input' ? (node.type ?? node.getAttribute('type') ?? 'text').toLowerCase() : '';
          if (node.disabled === true || (type !== 'hidden' && !isVisible(node))) {
            continue;
          }
          const id = `${formId}-${String(fields.length)}`;
          node.setAttribute(mark, id);
          const info: FieldInfoDraft = {
            tag: tag as FormFieldInfo['tag'],
            type: type === '' && tag === 'input' ? 'text' : type,
            name: node.getAttribute('name') ?? '',
            label: fieldLabelOf(node),
            placeholder: node.getAttribute('placeholder') ?? '',
            required: node.required === true,
          };
          const min = node.getAttribute('min');
          const max = node.getAttribute('max');
          const pattern = node.getAttribute('pattern');
          if (min !== null) info.min = min;
          if (max !== null) info.max = max;
          if (pattern !== null) info.pattern = pattern;
          if (typeof node.maxLength === 'number' && node.maxLength > 0) {
            info.maxLength = node.maxLength;
          }
          if (tag === 'select') {
            info.options = Array.from(node.options ?? [], (option) => option.value);
          }
          fields.push({ id, info });
        }
        let submitLabel = '';
        for (const candidate of form.querySelectorAll(
          'button, input[type="submit"], input[type="image"]',
        )) {
          const type = (candidate.type ?? candidate.getAttribute('type') ?? '').toLowerCase();
          if (type === 'submit' || type === 'image') {
            submitLabel = labelOf(candidate);
            break;
          }
        }
        forms.push({
          id: formId,
          action: form.getAttribute('action') ?? '',
          method: (form.getAttribute('method') ?? 'get').toLowerCase(),
          submitLabel,
          fields,
        });
      }

      return { links, buttons, forms };
    },
    { mark: MARK_ATTRIBUTE, limit: limits },
  );
}

/** CSS selector for an element marked by {@link capturePageSnapshot}. */
export function markedSelector(id: string): string {
  return `[${MARK_ATTRIBUTE}="${id}"]`;
}
