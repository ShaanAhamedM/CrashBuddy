import type { Page } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal, sanitizeSingleLineForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';

const CHECK_ID = 'speed/page-load-and-smoothness';
const MAX_ROUTES = 5;
const MAX_EVIDENCE_ITEMS = 20;

/**
 * Limits, chosen from Google's Core Web Vitals and kept loose on purpose: the page is measured on
 * this computer with no network delay, so anything over them will be slower still for real users.
 */
export const SPEED_LIMITS = {
  /** Main content later than this is slow (Google: "needs improvement" above 2.5 s). */
  slowLcpMs: 2_500,
  /** Main content later than this is very slow (Google: "poor" above 4 s). */
  verySlowLcpMs: 4_000,
  /** Layout jumping above this is noticeable (Google: "needs improvement" above 0.1). */
  jumpyCls: 0.1,
  /** Layout jumping above this is bad (Google: "poor" above 0.25). */
  veryJumpyCls: 0.25,
  /** One piece of script work longer than this freezes the page for the user. */
  freezeMs: 500,
  longFreezeMs: 1_000,
  /** A frame that takes longer than this is a visible stutter (60 fps is 17 ms). */
  slowFrameMs: 100,
  /** This many stutters in the short scroll test is choppy. */
  choppyFrameCount: 5,
  /** Images larger than these are heavy to download on a phone. */
  heavyImageBytes: 1_000_000,
  veryHeavyImageBytes: 3_000_000,
  /** An image this many times wider than it is shown is wasting bytes (3x leaves room for sharp screens). */
  oversizedImageRatio: 3,
  oversizedImageMinBytes: 300_000,
  /** Total JavaScript, unzipped. A typical app ships well under 1 MB. */
  heavyScriptBytes: 2_000_000,
  veryHeavyScriptBytes: 4_000_000,
} as const;

/** Runs in the page before any of its own code, so the observers see the whole load. */
const SPEED_RECORDER_SCRIPT = `(() => {
  const state = { lcp: 0, cls: 0, longTasks: [] };
  Object.defineProperty(window, '__crashbuddySpeed', { value: state, configurable: true });
  const watch = (type, onEntry) => {
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) onEntry(entry);
      }).observe({ type, buffered: true });
    } catch (_) {
      // This browser does not report this kind of entry.
    }
  };
  watch('largest-contentful-paint', (entry) => {
    state.lcp = entry.renderTime || entry.loadTime || entry.startTime;
  });
  // Layout shift is scored like Google's CLS: the worst burst of shifts, with bursts split by
  // a 1 s pause and capped at 5 s.
  let burst = 0;
  let burstStart = 0;
  let lastShift = 0;
  watch('layout-shift', (entry) => {
    if (entry.hadRecentInput) return;
    if (entry.startTime - lastShift > 1000 || entry.startTime - burstStart > 5000) {
      burst = 0;
      burstStart = entry.startTime;
    }
    burst += entry.value;
    lastShift = entry.startTime;
    if (burst > state.cls) state.cls = burst;
  });
  watch('longtask', (entry) => {
    state.longTasks.push(entry.duration);
  });
})();`;

/** Reads what the recorder saw during the load, then clears the long tasks for the scroll test. */
const READ_LOAD_SCRIPT = `(() => {
  const state = window.__crashbuddySpeed;
  if (!state) return null;
  const result = { lcp: state.lcp, cls: state.cls, longTasks: state.longTasks.slice() };
  state.longTasks.length = 0;
  return result;
})()`;

/**
 * Scrolls down the page in small steps for about 1.5 s while timing every frame. Pages with
 * nothing to scroll still get timed, which catches animations that stutter on their own.
 */
const SCROLL_TEST_SCRIPT = `(async () => {
  const gaps = [];
  let running = true;
  let last = 0;
  const tick = (time) => {
    if (last !== 0) gaps.push(time - last);
    last = time;
    if (running) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  const room = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
  const steps = 15;
  for (let step = 1; step <= steps; step += 1) {
    window.scrollTo(0, Math.round((room * step) / steps));
    await new Promise((done) => setTimeout(done, 100));
  }
  running = false;
  window.scrollTo(0, 0);
  const state = window.__crashbuddySpeed;
  return { gaps, longTasks: state ? state.longTasks.slice() : [] };
})()`;

/** Lists what the page downloaded and how its images are shown. */
const READ_RESOURCES_SCRIPT = `(() => {
  const resources = performance.getEntriesByType('resource').map((entry) => ({
    url: entry.name,
    type: entry.initiatorType,
    bytes: entry.decodedBodySize || 0,
  }));
  const images = Array.from(document.images).map((img) => ({
    url: img.currentSrc || img.src || '',
    naturalWidth: img.naturalWidth || 0,
    shownWidth: Math.round(img.getBoundingClientRect().width),
  }));
  return { resources, images };
})()`;

/** Development servers ship unminified code with live-reload helpers, so size numbers mean nothing. */
const DEV_BUNDLE_RE = /\/@vite\/client|@react-refresh|react-refresh|webpack-hmr|\.hot-update\./i;

const IMAGE_URL_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|tiff?)(?:[?#]|$)/i;

export interface ImageSample {
  readonly url: string;
  readonly bytes: number;
  readonly naturalWidth: number;
  readonly shownWidth: number;
}

/** What was measured on one page. Times are in milliseconds, sizes in bytes. */
export interface PageSpeedSample {
  readonly route: string;
  readonly navigationError?: string;
  readonly lcpMs: number;
  readonly cls: number;
  readonly loadLongTasksMs: readonly number[];
  readonly scrollFrameGapsMs: readonly number[];
  readonly scrollLongTasksMs: readonly number[];
  readonly images: readonly ImageSample[];
  readonly scriptBytes: number;
  readonly isDevBundle: boolean;
}

export interface SpeedIssue {
  readonly severity: Exclude<CheckSeverity, 'info' | 'critical'>;
  readonly route: string;
  readonly text: string;
}

function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

function kilobytes(bytes: number): string {
  return `${String(Math.round(bytes / 1000))} KB`;
}

function shortUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return sanitizeForTerminal(`${url.pathname}${url.search}`.slice(0, 120));
  } catch {
    // Not a full address; show it as it is.
    return sanitizeForTerminal(raw.slice(0, 120));
  }
}

/** Turns the numbers from one page into plain-words problems. Pure, so it is easy to test. */
export function judgePageSpeed(sample: PageSpeedSample): readonly SpeedIssue[] {
  const route = sample.route;
  const issues: SpeedIssue[] = [];
  const add = (severity: SpeedIssue['severity'], text: string): void => {
    issues.push({ severity, route, text: `${route}: ${text}` });
  };

  if (sample.lcpMs > SPEED_LIMITS.slowLcpMs) {
    add(
      sample.lcpMs > SPEED_LIMITS.verySlowLcpMs ? 'medium' : 'low',
      `the main content took ${seconds(sample.lcpMs)} to appear, even with no network delay (aim for under 2.5 s)`,
    );
  }

  // Judged on the score as shown (two decimals), so "0.10" is never reported as too high.
  const cls = Math.round(sample.cls * 100) / 100;
  if (cls > SPEED_LIMITS.jumpyCls) {
    add(
      cls > SPEED_LIMITS.veryJumpyCls ? 'medium' : 'low',
      `the layout jumps around while loading (layout shift score ${cls.toFixed(2)}, aim for 0.1 or less)`,
    );
  }

  const longestLoadTask = Math.max(0, ...sample.loadLongTasksMs);
  if (longestLoadTask >= SPEED_LIMITS.freezeMs) {
    add(
      longestLoadTask >= SPEED_LIMITS.longFreezeMs ? 'medium' : 'low',
      `the page froze for ${seconds(longestLoadTask)} while loading, so clicks and scrolling did nothing`,
    );
  }

  const slowFrames = sample.scrollFrameGapsMs.filter((gap) => gap > SPEED_LIMITS.slowFrameMs);
  const worstFrame = Math.max(0, ...sample.scrollFrameGapsMs, ...sample.scrollLongTasksMs);
  if (worstFrame >= SPEED_LIMITS.longFreezeMs) {
    add('medium', `scrolling froze for ${seconds(worstFrame)}`);
  } else if (
    slowFrames.length >= SPEED_LIMITS.choppyFrameCount ||
    worstFrame >= SPEED_LIMITS.freezeMs
  ) {
    add(
      'low',
      `scrolling and animations stutter (${String(slowFrames.length)} slow frame(s), worst ${String(Math.round(worstFrame))} ms)`,
    );
  }

  for (const image of sample.images) {
    if (image.bytes >= SPEED_LIMITS.heavyImageBytes) {
      add(
        image.bytes >= SPEED_LIMITS.veryHeavyImageBytes ? 'medium' : 'low',
        `image ${shortUrl(image.url)} is ${megabytes(image.bytes)}, which is slow to download on a phone`,
      );
    } else if (
      image.shownWidth > 0 &&
      image.naturalWidth >= image.shownWidth * SPEED_LIMITS.oversizedImageRatio &&
      image.bytes >= SPEED_LIMITS.oversizedImageMinBytes
    ) {
      add(
        'low',
        `image ${shortUrl(image.url)} is ${String(image.naturalWidth)} px wide but shown at ${String(image.shownWidth)} px (${kilobytes(image.bytes)} downloaded for nothing)`,
      );
    }
  }

  // Dev servers ship unminified code, so a size number from one would be a false alarm.
  if (!sample.isDevBundle && sample.scriptBytes >= SPEED_LIMITS.heavyScriptBytes) {
    add(
      sample.scriptBytes >= SPEED_LIMITS.veryHeavyScriptBytes ? 'medium' : 'low',
      `the page loads ${megabytes(sample.scriptBytes)} of JavaScript, which phones take seconds to run`,
    );
  }

  return issues;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function numbersOf(value: unknown): readonly number[] {
  return Array.isArray(value) ? value.map(numberOf) : [];
}

function stringOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function readResources(raw: unknown): {
  readonly images: readonly ImageSample[];
  readonly scriptBytes: number;
  readonly isDevBundle: boolean;
} {
  if (!isRecord(raw)) {
    return { images: [], scriptBytes: 0, isDevBundle: false };
  }
  const resources = Array.isArray(raw['resources']) ? raw['resources'].filter(isRecord) : [];
  const shownImages = Array.isArray(raw['images']) ? raw['images'].filter(isRecord) : [];

  let scriptBytes = 0;
  let isDevBundle = false;
  const imageBytes = new Map<string, number>();
  for (const entry of resources) {
    const url = stringOf(entry['url']);
    const type = stringOf(entry['type']);
    const bytes = numberOf(entry['bytes']);
    if (DEV_BUNDLE_RE.test(url)) {
      isDevBundle = true;
    }
    if (type === 'script') {
      scriptBytes += bytes;
    } else if (type === 'img' || IMAGE_URL_RE.test(url)) {
      imageBytes.set(url, Math.max(bytes, imageBytes.get(url) ?? 0));
    }
  }

  // One entry per image address; the size comes from the download list (cross-site images report 0).
  const images = new Map<string, ImageSample>();
  for (const shown of shownImages) {
    const url = stringOf(shown['url']);
    if (url === '' || url.startsWith('data:') || images.has(url)) {
      continue;
    }
    images.set(url, {
      url,
      bytes: imageBytes.get(url) ?? 0,
      naturalWidth: numberOf(shown['naturalWidth']),
      shownWidth: numberOf(shown['shownWidth']),
    });
  }
  // CSS background images are downloaded but not in document.images.
  for (const [url, bytes] of imageBytes) {
    if (!images.has(url)) {
      images.set(url, { url, bytes, naturalWidth: 0, shownWidth: 0 });
    }
  }

  return { images: [...images.values()], scriptBytes, isDevBundle };
}

async function measureRoute(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
): Promise<PageSpeedSample> {
  const safeRoute = sanitizeForTerminal(route);
  return withIsolatedPage(ctx, async (page: Page) => {
    await page.addInitScript({ content: SPEED_RECORDER_SCRIPT });
    try {
      await page.goto(resolveSafeProbeUrl(baseUrl, route).href, {
        waitUntil: 'load',
        timeout: 15_000,
      });
    } catch (error: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return {
        route: safeRoute,
        navigationError: sanitizeSingleLineForTerminal(detail),
        lcpMs: 0,
        cls: 0,
        loadLongTasksMs: [],
        scrollFrameGapsMs: [],
        scrollLongTasksMs: [],
        images: [],
        scriptBytes: 0,
        isDevBundle: false,
      };
    }
    await waitForNetworkIdleBounded(page, 3_000);
    // Late layout shifts and long tasks right after load still count.
    await page.waitForTimeout(500);

    const load: unknown = await page.evaluate(READ_LOAD_SCRIPT);
    const scroll: unknown = await page.evaluate(SCROLL_TEST_SCRIPT);
    const resources = readResources(await page.evaluate(READ_RESOURCES_SCRIPT));

    return {
      route: safeRoute,
      lcpMs: isRecord(load) ? numberOf(load['lcp']) : 0,
      cls: isRecord(load) ? numberOf(load['cls']) : 0,
      loadLongTasksMs: isRecord(load) ? numbersOf(load['longTasks']) : [],
      scrollFrameGapsMs: isRecord(scroll) ? numbersOf(scroll['gaps']) : [],
      scrollLongTasksMs: isRecord(scroll) ? numbersOf(scroll['longTasks']) : [],
      ...resources,
    };
  });
}

const SEVERITY_ORDER: Readonly<Record<SpeedIssue['severity'], number>> = {
  high: 0,
  medium: 1,
  low: 2,
};

export const pageSpeedCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Page Speed & Smoothness Check',
  category: 'browser',
  description:
    'Loads public pages in Chromium and measures how fast the main content appears, how much the layout jumps, page freezes, scroll and animation stutter, heavy images and heavy JavaScript.',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, CHECK_ID, startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, MAX_ROUTES);
    const samples: PageSpeedSample[] = [];
    for (const route of routes) {
      throwIfAborted(ctx.signal, 'Page speed check aborted.');
      samples.push(await measureRoute(ctx, requirement.localUrl, route));
    }

    const measured = samples.filter((sample) => sample.navigationError === undefined);
    if (measured.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped: no page loaded, so speed could not be measured.',
        evidence: samples
          .map((sample) => `${sample.route}: ${sample.navigationError ?? 'not loaded'}`)
          .join('\n'),
        durationMs: elapsedMs(startedAt),
      };
    }

    const issues = measured
      .flatMap(judgePageSpeed)
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
    const devNote = measured.some((sample) => sample.isDevBundle)
      ? '\nThe app ran as a development build, so JavaScript size was not judged.'
      : '';

    if (issues.length === 0) {
      const slowest = Math.max(...measured.map((sample) => sample.lcpMs));
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `${String(measured.length)} page(s) loaded fast and scrolled smoothly (slowest main content ${seconds(slowest)}).`,
        evidence: `Measured: ${measured.map((sample) => sample.route).join(', ')}${devNote}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const affected = [...new Set(issues.map((issue) => issue.route))];
    const preview = issues.slice(0, MAX_EVIDENCE_ITEMS).map((issue) => issue.text);
    const overflow =
      issues.length > MAX_EVIDENCE_ITEMS
        ? `\n...and ${String(issues.length - MAX_EVIDENCE_ITEMS)} more.`
        : '';
    return {
      id: CHECK_ID,
      passed: false,
      severity: issues[0]?.severity ?? 'low',
      summary: `Found ${String(issues.length)} speed or smoothness problem(s) on ${String(affected.length)} page(s).`,
      evidence: `${preview.join('\n')}${overflow}\nMeasured on this computer with no network delay; real phones on mobile data will be slower.${devNote}`,
      affectedTarget: affected.join(', '),
      fixHint:
        'Give images and embeds a fixed width and height (or aspect-ratio) so the layout does not jump; resize and compress big images (WebP or AVIF, srcset for small screens); split heavy JavaScript and load rarely used parts later (dynamic import); move slow work out of load and scroll handlers; animate only transform and opacity.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
