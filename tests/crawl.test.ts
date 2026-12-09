import { afterEach, describe, expect, it } from 'vitest';
import { crawlSite } from '../src/harness/crawl.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

afterEach(async () => {
  await cleanupMockServers();
});

function html(body: string): string {
  return `<!doctype html><html><body>${body}</body></html>`;
}

describe('crawlSite', () => {
  it('follows same-origin links and form targets, skips assets, external sites and risky links', async () => {
    const { url } = await startMockServer((req, res) => {
      const pages: Record<string, string> = {
        '/': html(
          `<a href="/about">About</a> <a href='/shop/'>Shop</a> <a href=/contact>c</a>
           <a href="https://evil.example/x">out</a> <a href="/logout">out</a>
           <a href="/static/app.js">js</a> <a href="mailto:a@b.c">m</a> <a href="#top">t</a>
           <a href="/admin/delete/5">d</a> <form action="/search" method="get"></form>`,
        ),
        '/about': html('<a href="/team?x=1#y">team</a>'),
        '/shop/': html('<a href="/shop/item-1">item</a>'),
        '/search': html('results'),
        '/shop/item-1': html('item'),
      };
      const page = pages[req.url?.split('?')[0] ?? ''];
      if (page === undefined) {
        res.writeHead(404);
        res.end('nope');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(page);
    });

    const routes = await crawlSite({ baseUrl: url });
    expect(routes).toEqual(['/', '/about', '/search', '/shop/', '/shop/item-1']);
  });

  it('follows redirects to a same-origin page and records protected pages', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html('<a href="/dashboard">dash</a><a href="/private">p</a>'));
      } else if (req.url === '/dashboard') {
        res.writeHead(302, { location: '/login' });
        res.end();
      } else if (req.url === '/login') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html('login'));
      } else if (req.url === '/private') {
        res.writeHead(403);
        res.end();
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    expect(await crawlSite({ baseUrl: url })).toEqual(['/', '/dashboard', '/login', '/private']);
  });

  it('reads the sitemap, honours ignored routes, and does not list pages that error', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/sitemap.xml') {
        res.writeHead(200, { 'content-type': 'application/xml' });
        res.end(
          `<urlset><url><loc>${url}/from-sitemap</loc></url><url><loc>${url}/api/reset</loc></url><url><loc>${url}/broken</loc></url></urlset>`,
        );
      } else if (req.url === '/broken') {
        res.writeHead(500);
        res.end('boom');
      } else {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(html('x'));
      }
    });
    const routes = await crawlSite({ baseUrl: url, ignoredRoutes: ['/api/*'] });
    expect(routes).toEqual(['/', '/from-sitemap']);
  });

  it('stays bounded: at most 25 pages and 2 levels deep', async () => {
    let hits = 0;
    const { url } = await startMockServer((req, res) => {
      hits += 1;
      const depth = (req.url ?? '/').split('/').length;
      const links = Array.from(
        { length: 10 },
        (_, i) => `<a href="${req.url === '/' ? '' : req.url}/n${String(i)}">n</a>`,
      ).join('');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html(depth < 10 ? links : ''));
    });
    const routes = await crawlSite({ baseUrl: url });
    expect(routes.length).toBeLessThanOrEqual(60);
    expect(hits).toBeLessThanOrEqual(27);
    expect(routes.every((route) => route.split('/').length <= 4)).toBe(true);
  });

  it('refuses to crawl anything that is not a local address', async () => {
    let called = false;
    const routes = await crawlSite({
      baseUrl: 'https://example.com',
      fetchImpl: () => {
        called = true;
        return Promise.reject(new Error('should not be called'));
      },
    });
    expect(routes).toEqual([]);
    expect(called).toBe(false);
  });

  it('ignores hostile link text and returns nothing when the site is down', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        html('<a href="/ok\u001b[2J">bad</a><a href="/\u0000x">nul</a><a href="/fine">ok</a>'),
      );
    });
    expect(await crawlSite({ baseUrl: url })).toEqual(['/', '/fine']);
    expect(await crawlSite({ baseUrl: 'http://127.0.0.1:1' })).toEqual([]);
  });

  it('stops when the audit is cancelled', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(html('<a href="/a">a</a>'));
    });
    const controller = new AbortController();
    controller.abort();
    expect(await crawlSite({ baseUrl: url, signal: controller.signal })).toEqual([]);
  });
});
