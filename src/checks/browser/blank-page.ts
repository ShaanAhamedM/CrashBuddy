import type { Page } from 'playwright';

interface BlankCheckElement {
  getBoundingClientRect(): { readonly width: number; readonly height: number };
}

interface BlankCheckGlobal {
  readonly document?: {
    readonly body: {
      readonly innerText: string;
      querySelectorAll(selector: string): Iterable<BlankCheckElement>;
    } | null;
  };
}

/**
 * Elements that make a page "not blank" even when it has no text: pictures, drawings, video,
 * embedded frames and any form control. Shared by every browser check so they agree on what blank means.
 */
export const VISUAL_CONTENT_SELECTOR =
  'img, svg, canvas, video, iframe, object, embed, input, button, textarea, select';

/**
 * True when the rendered page shows nothing: no text and no visible image, canvas, video, frame or control.
 * Image-only, canvas-only and iframe-only pages are therefore not blank.
 */
export async function isRenderedPageBlank(page: Page): Promise<boolean> {
  return page.evaluate((selector) => {
    function isDomGlobal(value: unknown): value is BlankCheckGlobal {
      return typeof value === 'object' && value !== null && 'document' in value;
    }

    const root: unknown = globalThis;
    if (!isDomGlobal(root) || root.document === undefined || root.document.body === null) {
      return true;
    }

    const body = root.document.body;
    if (body.innerText.trim().length > 0) {
      return false;
    }

    for (const el of Array.from(body.querySelectorAll(selector))) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        return false;
      }
    }

    return true;
  }, VISUAL_CONTENT_SELECTOR);
}
