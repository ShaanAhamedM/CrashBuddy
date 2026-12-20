import type { Page } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import { crawlSite } from '../src/harness/crawl.js';
import { crawlRenderedLinks } from '../src/harness/rendered-crawl.js';
import { startStaticServer, type StaticServerHandle } from '../src/harness/static-server.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

const servers: StaticServerHandle[] = [];
const sessions: BrowserSession[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.close()));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  await cleanupTempDirs();
});

/**
 * A page whose menu only exists after its script runs, like a React app built with Vite: the
 * links are made with createElement, so no `<a href>` text appears anywhere in the HTML.
 */
function appShell(links: readonly string[]): string {
  return [
    '<!doctype html><html><head><title>App</title></head>',
    '<body><div id="root"></div><script>',
    `var links = ${JSON.stringify(links)};`,
    'setTimeout(function () {',
    "  var nav = document.createElement('nav');",
    '  links.forEach(function (target) {',
    "    var link = document.createElement('a');",
    "    link.setAttribute('href', target);",
    '    link.textContent = target;',
    '    nav.appendChild(link);',
    '  });',
    "  document.getElementById('root').appendChild(nav);",
    '}, 300);',
    '</script></body></html>',
  ].join('\n');
}

async function startShellSite(): Promise<StaticServerHandle> {
  const dir = await createTempDir();
  await writeFixtureFiles(dir, {
    'index.html': appShell([
      '/about',
      '/pricing',
      '/logout',
      '/private-notes',
      'https://example.com/elsewhere',
      '/logo.png',
    ]),
    'about/index.html': appShell(['/team']),
    'pricing/index.html': appShell([]),
  });
  const server = await startStaticServer({
    rootDir: dir,
    port: 20000 + Math.floor(Math.random() * 20000),
  });
  servers.push(server);
  return server;
}

function openWith(session: BrowserSession) {
  return <T>(use: (page: Page) => Promise<T>): Promise<T> => session.withPage(use);
}

describe('crawlRenderedLinks', () => {
  it('finds the pages of an app whose links only appear after JavaScript runs', async () => {
    const site = await startShellSite();
    const session = createBrowserSession();
    sessions.push(session);

    // The plain crawl reads raw HTML, which is an empty shell here: it only sees the home page.
    expect(await crawlSite({ baseUrl: site.url })).toEqual(['/']);

    const routes = await crawlRenderedLinks({
      baseUrl: site.url,
      openPage: openWith(session),
      ignoredRoutes: ['/private-notes'],
    });

    // /team is only linked from /about, one page deeper.
    expect(routes).toEqual(['/about', '/pricing', '/team']);
  }, 120_000);

  it('never opens anything for an address that is not on this computer', async () => {
    let opened = false;
    const routes = await crawlRenderedLinks({
      baseUrl: 'https://example.com/',
      openPage: async () => {
        opened = true;
        throw new Error('must not open');
      },
    });
    expect(routes).toEqual([]);
    expect(opened).toBe(false);
  });

  it('returns nothing instead of failing when the browser cannot start', async () => {
    const routes = await crawlRenderedLinks({
      baseUrl: 'http://127.0.0.1:9/',
      openPage: async () => {
        throw new Error('Chromium is not installed');
      },
    });
    expect(routes).toEqual([]);
  });

  it('stops at the page limit', async () => {
    const site = await startShellSite();
    const session = createBrowserSession();
    sessions.push(session);

    const routes = await crawlRenderedLinks({
      baseUrl: site.url,
      openPage: openWith(session),
      maxPages: 1,
    });

    // Only the home page was opened, so the links it shows are listed but /team is never seen.
    expect(routes).toEqual(['/about', '/pricing', '/private-notes']);
  }, 120_000);
});
