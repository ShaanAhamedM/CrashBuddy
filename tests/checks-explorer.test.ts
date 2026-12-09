import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { interactiveUiChaosCheck } from '../src/checks/browser/interactive-ui-chaos.js';
import { brokenLinksCheck } from '../src/checks/explorer/broken-links.js';
import { clickErrorsCheck } from '../src/checks/explorer/click-errors.js';
import { formSubmissionCheck } from '../src/checks/explorer/form-submission.js';
import { JOURNEY_FILE_NAME } from '../src/explorer/journey-file.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';
import { startJourneySite } from './helpers/journey-site.js';
import { startSeededSite } from './helpers/seeded-site.js';

const sessions: BrowserSession[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await cleanupMockServers();
});

function makeContext(overrides: Partial<CheckContext> = {}): CheckContext {
  const session = createBrowserSession();
  sessions.push(session);
  return {
    targetPath: '/tmp/explorer-site',
    discoveredRoutes: ['/'],
    discovery: createEmptyDiscovery('/tmp/explorer-site'),
    browserSession: session,
    ...overrides,
  };
}

async function runAll(ctx: CheckContext): Promise<Record<string, CheckResult>> {
  const results: Record<string, CheckResult> = {};
  for (const plugin of [brokenLinksCheck, clickErrorsCheck, formSubmissionCheck] as CheckPlugin[]) {
    results[plugin.id] = await plugin.run(ctx);
  }
  return results;
}

describe('explorer checks on a site with seeded bugs', () => {
  it('report each kind of bug with the right severity and share one walk', async () => {
    const site = await startSeededSite();
    const results = await runAll(makeContext({ localUrl: site.handle.url }));

    const links = results['explorer/broken-links'];
    expect(links?.passed).toBe(false);
    expect(links?.severity).toBe('medium');
    expect(links?.evidence).toContain('/ -> /missing-page (HTTP 404)');
    expect(links?.evidence).toContain('/about -> /also-missing (HTTP 404)');
    expect(links?.fixHint).toBeTruthy();

    const clicks = results['explorer/click-errors'];
    expect(clicks?.passed).toBe(false);
    expect(clicks?.severity).toBe('high');
    expect(clicks?.evidence).toContain(
      '/buggy: clicked "Show details" -> uncaught error: seeded click crash',
    );
    expect(clicks?.evidence).toContain(
      '/buggy: clicked "Load more" -> server error: 500 GET /api/fail',
    );
    expect(clicks?.evidence).not.toContain('Delete everything');
    expect(clicks?.affectedTarget).toBe('/buggy');

    const forms = results['explorer/form-submission'];
    expect(forms?.passed).toBe(false);
    expect(forms?.severity).toBe('high');
    expect(forms?.evidence).toContain(
      '/contact: submitted form to /contact -> server error: 500 POST /contact',
    );

    // Three checks, one exploration: the contact form was submitted exactly once.
    expect(site.log.contactBodies).toHaveLength(1);
  }, 180_000);
});

describe('explorer checks on a healthy site', () => {
  it('pass, and skip honestly when there is nothing to click or submit', async () => {
    const { url } = await startMockServer((req, res) => {
      res.writeHead(req.url === '/' || req.url === '/about' ? 200 : 404, {
        'content-type': 'text/html',
      });
      res.end('<h1>Hello</h1><a href="/about">About</a><a href="/">Home</a>');
    });
    const results = await runAll(makeContext({ localUrl: url }));

    expect(results['explorer/broken-links']).toMatchObject({ passed: true, severity: 'info' });
    expect(results['explorer/broken-links']?.skipped).toBeUndefined();
    expect(results['explorer/click-errors']).toMatchObject({ passed: true, skipped: true });
    expect(results['explorer/click-errors']?.summary).toContain('no safe buttons');
    expect(results['explorer/form-submission']).toMatchObject({ passed: true, skipped: true });
  }, 180_000);

  it('pass with counts when buttons and forms work', async () => {
    const { url } = await startMockServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        req.url === '/search'
          ? '<h1>Results</h1>'
          : '<button onclick="document.title=\'ok\'">Save</button><form action="/search"><input name="q"><button>Go</button></form>',
      );
    });
    const results = await runAll(makeContext({ localUrl: url }));
    expect(results['explorer/click-errors']?.summary).toContain('Clicked 1 button(s)');
    expect(results['explorer/click-errors']?.passed).toBe(true);
    expect(results['explorer/form-submission']?.summary).toContain('Submitted 1 form(s)');
    expect(results['explorer/form-submission']?.passed).toBe(true);
  }, 180_000);
});

describe('explorer checks that cannot run', () => {
  it('skip without a server and with --no-browser', async () => {
    const withoutServer = await runAll(makeContext());
    const withoutBrowser = await runAll(
      makeContext({ localUrl: 'http://127.0.0.1:9', skipBrowser: true }),
    );
    for (const result of [...Object.values(withoutServer), ...Object.values(withoutBrowser)]) {
      expect(result).toMatchObject({ passed: true, skipped: true });
    }
  });

  it('skip when no page of the site can be opened', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(404);
      res.end('nothing here');
    });
    const results = await runAll(makeContext({ localUrl: url }));
    for (const result of Object.values(results)) {
      expect(result).toMatchObject({ passed: true, skipped: true });
      expect(result.summary).toContain('no page of the site could be opened');
    }
  }, 180_000);

  it('count toward the Quality score area', () => {
    for (const id of [
      'explorer/broken-links',
      'explorer/click-errors',
      'explorer/form-submission',
    ]) {
      expect(getScoreAreaForCheckId(id)).toBe('quality');
    }
  });
});

describe('explorer checks and hostile pages', () => {
  it('never print control characters from page text into results', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<button onclick="throw new Error(\'bad\\u001b[31m news\')">Open\u001b[2J menu</button>',
      );
    });
    const results = await runAll(makeContext({ localUrl: url }));
    const clicks = results['explorer/click-errors'];
    expect(clicks?.passed).toBe(false);
    // eslint-disable-next-line no-control-regex
    expect(JSON.stringify(results)).not.toMatch(/\u001b/);
    expect(clicks?.evidence).toContain('uncaught error');
  }, 180_000);
});

describe('explorer checks and the older browser checks', () => {
  it('do not blame the user twice for an error another check already reported', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<button onclick="throw new Error('shared crash')">Open</button>`);
    });
    const ctx = makeContext({ localUrl: url });

    const first = await interactiveUiChaosCheck.run(ctx);
    expect(first.passed).toBe(false);
    expect(first.evidence).toContain('shared crash');

    const second = await clickErrorsCheck.run(ctx);
    expect(second.passed).toBe(true);
    expect(second.evidence).toContain('already reported by browser/interactive-ui-chaos');
    expect(second.evidence).not.toContain('shared crash');
  }, 180_000);
});

describe('explorer checks with a login journey', () => {
  const passwordVariable = 'CRASHBUDDY_TEST_EXPLORER_PASSWORD';
  const password = ['hunter', 'Zk39xQ'].join('-');
  const loginJourney = {
    name: 'Log in',
    steps: [
      { action: 'goto', path: '/login' },
      { action: 'fill', target: 'Email', value: 'tester@example.test' },
      { action: 'fill', target: 'Password', value: '{{userA.password}}' },
      { action: 'click', target: 'Log in' },
      { action: 'expect', text: 'Your account' },
    ],
  };
  const journeyFile = {
    accounts: { userA: { password: `env:${passwordVariable}` } },
    journeys: [loginJourney],
    loginJourney: 'Log in',
  };
  const projectDirs: string[] = [];

  afterEach(async () => {
    Reflect.deleteProperty(process.env, passwordVariable);
    await Promise.all(
      projectDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  async function projectWith(content: unknown): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'crashbuddy-login-explore-'));
    projectDirs.push(dir);
    await writeFile(join(dir, JOURNEY_FILE_NAME), JSON.stringify(content), 'utf8');
    return dir;
  }

  it('explores the logged-in pages after playing the login journey', async () => {
    process.env[passwordVariable] = password;
    const site = await startJourneySite();
    const dir = await projectWith(journeyFile);
    const result = await clickErrorsCheck.run(
      makeContext({
        targetPath: dir,
        localUrl: site.handle.url,
        discoveredRoutes: ['/', '/account'],
      }),
    );
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain(
      '/account: clicked "Open settings" -> server error: 500 GET /api/settings-fail',
    );
    expect(JSON.stringify(result)).not.toContain(password);
  }, 180_000);

  it('does not see logged-in pages without a login journey', async () => {
    const site = await startJourneySite();
    const result = await clickErrorsCheck.run(
      makeContext({ localUrl: site.handle.url, discoveredRoutes: ['/', '/account'] }),
    );
    expect(result.evidence).not.toContain('Open settings');
  }, 180_000);

  it('explores without logging in and says why when the login cannot run', async () => {
    const site = await startJourneySite();
    const dir = await projectWith(journeyFile);
    const result = await clickErrorsCheck.run(
      makeContext({
        targetPath: dir,
        localUrl: site.handle.url,
        discoveredRoutes: ['/', '/account'],
      }),
    );
    expect(result.evidence).not.toContain('Open settings');
    const links = await brokenLinksCheck.run(
      makeContext({
        targetPath: dir,
        localUrl: site.handle.url,
        discoveredRoutes: ['/', '/account'],
      }),
    );
    expect(`${result.evidence}${links.evidence}${result.summary}`).toContain(passwordVariable);
  }, 180_000);
});
