import type { IncomingMessage, ServerResponse } from 'node:http';
import { startMockServer, type MockHttpServerHandle } from './mock-server.js';

export interface JourneySiteOptions {
  /** Every signup after this many successful ones answers with a server error. */
  readonly failAfterSignups?: number;
  /** Milliseconds each signup takes, to give load tests something to measure. */
  readonly signupDelayMs?: number;
}

export interface JourneySite {
  readonly handle: MockHttpServerHandle;
  /** One entry per successful signup, in order. */
  readonly signups: { readonly email: string; readonly password: string }[];
}

function html(body: string): string {
  return `<!doctype html><html><body>${body}</body></html>`;
}

const SIGNUP_PAGE = (message = ''): string =>
  html(`<h1>Sign up</h1>${message}
    <form method="post" action="/signup">
      <label for="e">Email</label><input id="e" name="email" type="email">
      <label for="p">Password</label><input id="p" name="password" type="password">
      <button type="submit">Create account</button>
    </form>`);

function readBody(req: IncomingMessage): Promise<URLSearchParams> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      resolveBody(new URLSearchParams(Buffer.concat(chunks).toString('utf8')));
    });
  });
}

function send(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/html' });
  res.end(body);
}

/**
 * A small sign-up site for journey tests. A sign-up with an email that was used before shows
 * "Email already taken", so a journey that reuses one email fails and `{{unique}}` matters.
 */
export async function startJourneySite(options: JourneySiteOptions = {}): Promise<JourneySite> {
  const signups: JourneySite['signups'] = [];
  const handle = await startMockServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/signup' && req.method === 'POST') {
      const body = await readBody(req);
      const email = body.get('email') ?? '';
      if (options.signupDelayMs !== undefined) {
        await new Promise((done) => setTimeout(done, options.signupDelayMs));
      }
      if (options.failAfterSignups !== undefined && signups.length >= options.failAfterSignups) {
        send(res, 500, html('<h1>Internal Server Error</h1>'));
      } else if (signups.some((entry) => entry.email === email)) {
        send(res, 200, SIGNUP_PAGE('<p>Email already taken</p>'));
      } else {
        signups.push({ email, password: body.get('password') ?? '' });
        res.writeHead(303, { location: '/welcome' });
        res.end();
      }
      return;
    }
    switch (url.pathname) {
      case '/signup':
        send(res, 200, SIGNUP_PAGE());
        return;
      case '/welcome':
        send(res, 200, html('<h1>Welcome aboard</h1>'));
        return;
      case '/flaky':
        send(res, 200, html(`<h1>Flaky</h1><script>fetch('/api/boom')</script>`));
        return;
      case '/api/boom':
        send(res, 500, '{"error":"seeded"}');
        return;
      default:
        send(res, 404, html('<h1>Not found</h1>'));
    }
  });
  return { handle, signups };
}
