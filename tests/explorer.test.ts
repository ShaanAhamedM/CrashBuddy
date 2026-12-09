import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import {
  DEFAULT_EXPLORE_BUDGET,
  exploreSite,
  type ExplorationReport,
} from '../src/explorer/explorer.js';
import { cleanupMockServers } from './helpers/mock-server.js';
import { startSeededSite, type SeededSite } from './helpers/seeded-site.js';

const sessions: BrowserSession[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await cleanupMockServers();
});

async function explore(
  site: SeededSite,
  extra: Partial<Parameters<typeof exploreSite>[0]> = {},
): Promise<ExplorationReport> {
  const session = createBrowserSession();
  sessions.push(session);
  return exploreSite({
    baseUrl: site.handle.url,
    seedRoutes: [],
    openPage: (use) => session.withPage(use),
    ...extra,
  });
}

describe('exploreSite on a site with seeded bugs', () => {
  it('visits the pages it can reach and reports dead links with where they were found', async () => {
    const site = await startSeededSite();
    const report = await explore(site);

    expect(report.pagesVisited).toEqual(
      expect.arrayContaining(['/', '/about', '/buggy', '/contact']),
    );
    expect(report.brokenLinks).toEqual(
      expect.arrayContaining([
        { from: '/', to: '/missing-page', status: 404 },
        { from: '/about', to: '/also-missing', status: 404 },
      ]),
    );
    expect(report.brokenLinks.map((link) => link.to)).not.toContain('/logout');
    expect(report.endedBecause).toBe('finished');
  }, 120_000);

  it('finds buttons that crash or call a failing endpoint, and leaves risky ones alone', async () => {
    const site = await startSeededSite();
    const report = await explore(site);

    const byAction = new Map(report.clickProblems.map((entry) => [entry.action, entry]));
    const crash = byAction.get('clicked "Show details"');
    expect(crash?.route).toBe('/buggy');
    expect(crash?.problems).toEqual([
      { kind: 'page-error', detail: expect.stringContaining('seeded click crash') },
    ]);
    expect(byAction.get('clicked "Load more"')?.problems).toEqual([
      { kind: 'server-error', detail: '500 GET /api/fail' },
    ]);
    expect(byAction.has('clicked "Harmless"')).toBe(false);

    expect(site.log.requests).not.toContain('POST /api/delete');
    expect(site.log.requests).not.toContain('GET /logout');
    expect(report.skipped).toContainEqual(
      expect.objectContaining({ route: '/buggy', action: 'clicked "Delete everything"' }),
    );
  }, 120_000);

  it('submits forms with fake data, reports the one that crashes, and skips the login form', async () => {
    const site = await startSeededSite();
    const report = await explore(site);

    expect(report.formProblems).toEqual([
      {
        route: '/contact',
        action: 'submitted form to /contact',
        problems: [{ kind: 'server-error', detail: '500 POST /contact' }],
      },
    ]);
    expect(site.log.contactBodies).toHaveLength(1);
    const body = new URLSearchParams(site.log.contactBodies[0]);
    expect(body.get('email')).toMatch(/^crashbuddy\+\d+@example\.test$/);
    expect(body.get('name')).toBe('CrashBuddy Tester');
    expect(body.get('message')).toContain('CrashBuddy test message');

    expect(report.skipped).toContainEqual(
      expect.objectContaining({
        route: '/contact',
        action: 'submitted form to /login',
        reason: expect.stringContaining('password'),
      }),
    );
    // The search form (GET) works, and following it leads to a new page.
    expect(report.pagesVisited).toContain('/search');
    expect(report.formsTried).toBeGreaterThanOrEqual(2);
  }, 120_000);

  it('never visits other websites', async () => {
    const site = await startSeededSite();
    const report = await explore(site);
    expect(report.pagesVisited.every((route) => route.startsWith('/'))).toBe(true);
    expect(site.log.requests.every((line) => !line.includes('elsewhere'))).toBe(true);
  }, 120_000);

  it('respects ignored routes', async () => {
    const site = await startSeededSite();
    const report = await explore(site, { ignoredRoutes: ['/contact', '/buggy'] });
    expect(report.pagesVisited).not.toContain('/contact');
    expect(report.pagesVisited).not.toContain('/buggy');
    expect(site.log.requests.some((line) => line.endsWith('/contact'))).toBe(false);
    expect(report.clickProblems).toEqual([]);
  }, 120_000);

  it('stops at the page budget and says so', async () => {
    const site = await startSeededSite();
    const report = await explore(site, {
      budget: { ...DEFAULT_EXPLORE_BUDGET, maxPages: 2, maxClicksPerPage: 0, maxFormsPerPage: 0 },
    });
    expect(report.pagesVisited).toHaveLength(2);
    expect(report.endedBecause).toBe('page-budget');
  }, 120_000);

  it('stops at the time budget and says so', async () => {
    const site = await startSeededSite();
    const report = await explore(site, {
      budget: { ...DEFAULT_EXPLORE_BUDGET, maxTotalMs: -1 },
    });
    expect(report.pagesVisited).toEqual([]);
    expect(report.endedBecause).toBe('time-budget');
  }, 120_000);

  it('stops when the run is cancelled', async () => {
    const site = await startSeededSite();
    const controller = new AbortController();
    controller.abort();
    await expect(explore(site, { signal: controller.signal })).rejects.toThrow(/abort/i);
  }, 120_000);
});
