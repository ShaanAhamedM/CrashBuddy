import type { IncomingMessage, ServerResponse } from 'node:http';
import { startMockServer, type MockHttpServerHandle } from './mock-server.js';

/** Requests the sample site received, so tests can prove what the explorer did and did not touch. */
export interface SeededSiteLog {
  readonly requests: string[];
  readonly contactBodies: string[];
}

export interface SeededSite {
  readonly handle: MockHttpServerHandle;
  readonly log: SeededSiteLog;
}

function page(body: string): string {
  return `<!doctype html><html><head><title>Sample</title></head><body>${body}</body></html>`;
}

const PAGES: Readonly<Record<string, string>> = {
  '/': page(`
    <h1>Sample shop</h1>
    <a href="/about">About</a>
    <a href="/missing-page">Old promo</a>
    <a href="/buggy">Buggy page</a>
    <a href="/contact">Contact</a>
    <a href="/logout">Log out</a>
    <a href="https://elsewhere.example.test/">Partner</a>`),
  '/about': page('<h1>About</h1><a href="/">Home</a><a href="/also-missing">More</a>'),
  '/buggy': page(`
    <h1>Buggy</h1>
    <button id="boom" onclick="throw new Error('seeded click crash')">Show details</button>
    <button id="api" onclick="fetch('/api/fail')">Load more</button>
    <button id="fine" onclick="document.title='clicked'">Harmless</button>
    <button id="danger" onclick="fetch('/api/delete', {method: 'POST'})">Delete everything</button>
    <form action="/search" method="get">
      <input name="q" placeholder="Search"><button type="submit">Go</button>
    </form>`),
  '/contact': page(`
    <h1>Contact</h1>
    <form action="/contact" method="post">
      <label for="n">Your name</label><input id="n" name="name" required>
      <label for="e">Email</label><input id="e" name="email" type="email" required>
      <label for="m">Message</label><textarea id="m" name="message"></textarea>
      <button type="submit">Send</button>
    </form>
    <form action="/login" method="post">
      <input name="user"><input name="pass" type="password"><button type="submit">Log in</button>
    </form>`),
  '/search': page('<h1>Results</h1>'),
};

function handle(req: IncomingMessage, res: ServerResponse, log: SeededSiteLog): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  log.requests.push(`${req.method ?? 'GET'} ${url.pathname}`);
  if (url.pathname === '/api/fail') {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"seeded server failure"}');
    return;
  }
  if (url.pathname === '/contact' && req.method === 'POST') {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      log.contactBodies.push(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Internal Server Error');
    });
    return;
  }
  const html = PAGES[url.pathname];
  if (html === undefined) {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<h1>Not found</h1>');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(html);
}

/**
 * A tiny shop with seeded bugs for explorer tests: a dead link on two pages, a button that throws,
 * a button whose request returns 500, a contact form that crashes the server, plus things the
 * explorer must leave alone (log out, a delete button, a password form, another website).
 */
export async function startSeededSite(): Promise<SeededSite> {
  const log: SeededSiteLog = { requests: [], contactBodies: [] };
  const handleRequest = await startMockServer((req, res) => {
    handle(req, res, log);
  });
  return { handle: handleRequest, log };
}
