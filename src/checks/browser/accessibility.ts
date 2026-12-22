import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { Page } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeSingleLineForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';

const CHECK_ID = 'browser/accessibility-basics';
const MAX_ROUTES = 5;
const MAX_EVIDENCE_RULES = 15;
const AXE_TIMEOUT_MS = 15_000;

/** The WCAG 2.0 and 2.1 A and AA rules: the level most laws and app stores ask for. */
const WCAG_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] as const;

/** axe-core's own impact words. "minor" problems are left out to keep the report useful. */
export type AxeImpact = 'critical' | 'serious' | 'moderate';
const IMPACT_ORDER: Readonly<Record<AxeImpact, number>> = { critical: 0, serious: 1, moderate: 2 };

/** One kind of problem on one page, as axe-core reports it. */
export interface AccessibilityViolation {
  readonly ruleId: string;
  readonly impact: AxeImpact;
  readonly help: string;
  readonly helpUrl: string;
  readonly count: number;
  readonly example: string;
}

export interface PageAccessibility {
  readonly route: string;
  readonly violations: readonly AccessibilityViolation[];
  /** Why the page could not be scanned, when it could not. */
  readonly failure?: string;
}

let axeSourcePromise: Promise<string> | undefined;

/** Reads the axe-core script once per run; it is injected into each page. */
function loadAxeSource(): Promise<string> {
  axeSourcePromise ??= readFile(
    createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
    'utf8',
  );
  return axeSourcePromise;
}

/**
 * Runs axe in the page with a time limit. It is passed as text so it runs through the debugger
 * connection, which a page's Content-Security-Policy cannot block.
 */
const RUN_AXE_SCRIPT = `(async () => {
  if (typeof window.axe === 'undefined') return { error: 'axe-core did not load in the page' };
  const timeout = new Promise((done) => setTimeout(() => done({ error: 'timed out' }), ${String(AXE_TIMEOUT_MS)}));
  const scan = window.axe
    .run(document, {
      runOnly: { type: 'tag', values: ${JSON.stringify(WCAG_TAGS)} },
      resultTypes: ['violations'],
    })
    .then((results) => ({
      violations: results.violations.map((rule) => ({
        id: rule.id,
        impact: rule.impact,
        help: rule.help,
        helpUrl: rule.helpUrl,
        count: rule.nodes.length,
        example: rule.nodes.length > 0 ? String(rule.nodes[0].target[0]) : '',
      })),
    }))
    .catch((error) => ({ error: String(error && error.message ? error.message : error) }));
  return Promise.race([scan, timeout]);
})()`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReportedImpact(value: unknown): value is AxeImpact {
  return value === 'critical' || value === 'serious' || value === 'moderate';
}

function text(value: unknown, max = 160): string {
  return typeof value === 'string' ? sanitizeSingleLineForTerminal(value).slice(0, max) : '';
}

/** Checks the shape of what came back from the page; anything odd is dropped, never trusted. */
export function readAxeViolations(raw: unknown): readonly AccessibilityViolation[] {
  if (!isRecord(raw) || !Array.isArray(raw['violations'])) {
    return [];
  }
  const violations: AccessibilityViolation[] = [];
  for (const rule of raw['violations']) {
    if (!isRecord(rule) || !isReportedImpact(rule['impact'])) {
      continue;
    }
    const count = typeof rule['count'] === 'number' ? rule['count'] : 0;
    if (count <= 0) {
      continue;
    }
    violations.push({
      ruleId: text(rule['id'], 60),
      impact: rule['impact'],
      help: text(rule['help']),
      // The guide links end in "?application=axeAPI", which adds nothing and looks like a secret.
      helpUrl: text(rule['helpUrl'], 200).replace(/\?.*$/, ''),
      count,
      example: text(rule['example'], 100),
    });
  }
  return violations;
}

async function scanRoute(
  ctx: CheckContext,
  baseUrl: string,
  route: string,
  axeSource: string,
): Promise<PageAccessibility> {
  const safeRoute = sanitizeSingleLineForTerminal(route);
  return withIsolatedPage(ctx, async (page: Page) => {
    try {
      await page.goto(resolveSafeProbeUrl(baseUrl, route).href, {
        waitUntil: 'domcontentloaded',
        timeout: 15_000,
      });
      await waitForNetworkIdleBounded(page, 3_000);
      await page.evaluate(axeSource);
      const raw: unknown = await page.evaluate(RUN_AXE_SCRIPT);
      if (isRecord(raw) && typeof raw['error'] === 'string') {
        return { route: safeRoute, violations: [], failure: text(raw['error']) };
      }
      return { route: safeRoute, violations: readAxeViolations(raw) };
    } catch (error: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return { route: safeRoute, violations: [], failure: text(detail) };
    }
  });
}

interface GroupedRule {
  readonly ruleId: string;
  readonly impact: AxeImpact;
  readonly help: string;
  readonly helpUrl: string;
  readonly example: string;
  count: number;
  readonly routes: string[];
}

/** Puts the same problem on different pages into one line, worst first. */
export function groupViolations(pages: readonly PageAccessibility[]): readonly GroupedRule[] {
  const byRule = new Map<string, GroupedRule>();
  for (const page of pages) {
    for (const violation of page.violations) {
      const existing = byRule.get(violation.ruleId);
      if (existing === undefined) {
        byRule.set(violation.ruleId, { ...violation, routes: [page.route] });
      } else {
        existing.count += violation.count;
        if (!existing.routes.includes(page.route)) {
          existing.routes.push(page.route);
        }
      }
    }
  }
  return [...byRule.values()].sort(
    (a, b) => IMPACT_ORDER[a.impact] - IMPACT_ORDER[b.impact] || b.count - a.count,
  );
}

function describeRule(rule: GroupedRule): string {
  const example = rule.example !== '' ? `, e.g. ${rule.example}` : '';
  const guide = rule.helpUrl !== '' ? ` (how to fix: ${rule.helpUrl})` : '';
  return `[${rule.impact}] ${rule.help}: ${String(rule.count)} element(s) on ${rule.routes.join(', ')}${example}${guide}`;
}

export const accessibilityCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Accessibility Basics Check',
  category: 'browser',
  description:
    'Scans public pages with axe-core for WCAG 2.1 A/AA problems such as missing labels, missing image descriptions, low contrast and buttons with no name.',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, CHECK_ID, startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const axeSource = await loadAxeSource();
    const routes = selectPublicPageRoutes(ctx, MAX_ROUTES);
    const pages: PageAccessibility[] = [];
    for (const route of routes) {
      throwIfAborted(ctx.signal, 'Accessibility check aborted.');
      pages.push(await scanRoute(ctx, requirement.localUrl, route, axeSource));
    }

    const scanned = pages.filter((page) => page.failure === undefined);
    const failures = pages
      .filter((page) => page.failure !== undefined)
      .map((page) => `${page.route}: could not scan (${page.failure ?? 'unknown'})`);
    if (scanned.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped: no page could be scanned for accessibility.',
        evidence: failures.join('\n'),
        durationMs: elapsedMs(startedAt),
      };
    }

    const rules = groupViolations(scanned);
    const failureNote = failures.length > 0 ? `\n${failures.join('\n')}` : '';
    if (rules.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `${String(scanned.length)} page(s) passed the automatic WCAG 2.1 A/AA accessibility scan.`,
        evidence: `Scanned: ${scanned.map((page) => page.route).join(', ')}. Automatic scans catch about a third of problems; also try the site with a keyboard only.${failureNote}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const affected = [...new Set(rules.flatMap((rule) => rule.routes))];
    const overflow =
      rules.length > MAX_EVIDENCE_RULES
        ? `\n...and ${String(rules.length - MAX_EVIDENCE_RULES)} more kind(s) of problem.`
        : '';
    const hasSerious = rules.some((rule) => rule.impact !== 'moderate');
    return {
      id: CHECK_ID,
      passed: false,
      // Kept below high on purpose: these hurt real people but should not block a launch alone.
      severity: hasSerious ? 'medium' : 'low',
      summary: `Found ${String(rules.length)} kind(s) of accessibility problem on ${String(affected.length)} page(s).`,
      evidence: `${rules.slice(0, MAX_EVIDENCE_RULES).map(describeRule).join('\n')}${overflow}${failureNote}`,
      affectedTarget: affected.join(', '),
      fixHint:
        'Give every image an alt text (empty alt="" for decoration), every form field a <label>, and every icon button an aria-label; make text contrast at least 4.5:1; set <html lang>; use real <button> and <a> elements so the keyboard works.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
