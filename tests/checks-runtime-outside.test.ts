import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_CHECK_PLUGINS } from '../src/checks/index.js';
import {
  cookieFlagsCheck,
  evaluateCookie,
  parseSetCookieHeader,
} from '../src/checks/runtime/cookie-flags.js';
import { debugPagesCheck } from '../src/checks/runtime/debug-pages.js';
import { exposedFilesCheck } from '../src/checks/runtime/exposed-files.js';
import type { CheckContext, CheckResult } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

function makeContext(overrides: Partial<CheckContext> = {}): CheckContext {
  return {
    targetPath: '/tmp/outside-app',
    discoveredRoutes: [],
    discovery: createEmptyDiscovery('/tmp/outside-app'),
    ...overrides,
  };
}

function assertNoControlChars(result: CheckResult): void {
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain('\u001b');
  expect(serialized).not.toContain('\u0007');
  expect(serialized).not.toContain('\u009b');
  expect(serialized).not.toContain('\u202E');
  expect(serialized).not.toContain('\u202e');
}

async function getClosedServerUrl(): Promise<string> {
  const handle = await startMockServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((resolve) => {
    handle.server.close(() => {
      resolve();
    });
    handle.server.closeAllConnections();
  });
  return handle.url;
}

afterEach(async () => {
  await cleanupMockServers();
});

describe('outside attack checks registration & --no-server skip', () => {
  it('registers the three checks after config/cors-and-headers in DEFAULT_CHECK_PLUGINS', () => {
    const ids = DEFAULT_CHECK_PLUGINS.map((plugin) => plugin.id);
    const corsIdx = ids.indexOf('config/cors-and-headers');
    expect(corsIdx).toBeGreaterThanOrEqual(0);
    expect(ids[corsIdx + 1]).toBe('config/exposed-files');
    expect(ids[corsIdx + 2]).toBe('config/cookie-flags');
    expect(ids[corsIdx + 3]).toBe('config/debug-pages');
  });

  it('skips cleanly when localUrl is absent', async () => {
    const ctx = makeContext();
    for (const check of [exposedFilesCheck, cookieFlagsCheck, debugPagesCheck]) {
      const result = await check.run(ctx);
      expect(result.passed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.severity).toBe('info');
    }
  });
});

describe('config/exposed-files', () => {
  it('passes against a clean server returning 404 for sensitive paths', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not found');
    });

    const result = await exposedFilesCheck.run(makeContext({ localUrl: url }));
    expect(result.id).toBe('config/exposed-files');
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
    expect(result.skipped).toBeUndefined();
  });

  it('passes against a SPA-fallback server returning 200 HTML for every path', async () => {
    const spaHtml =
      '<!DOCTYPE html><html><head><title>App</title></head><body><div id="root">Welcome</div></body></html>';
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(spaHtml);
    });

    const result = await exposedFilesCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('detects critical exposed .env, .git/config, and SQL dump without leaking secret values', async () => {
    const awsKey = ['AKIA', 'J4Q7W2XB6N9TRM3D'].join('');
    const dbPassword = ['super_secret_', 'db_pass_9911'].join('');
    const privateKeyBody = [
      '-----BEGIN OPENSSH',
      ' PRIVATE KEY-----',
      '\nb3BlbnNzaC1rZXktdjEAAAA=',
      '\n-----END OPENSSH',
      ' PRIVATE KEY-----',
    ].join('');

    const { url } = await startMockServer((req, res) => {
      if (req.url === '/.env') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`AWS_ACCESS_KEY_ID=${awsKey}\nDB_PASS=${dbPassword}\n`);
        return;
      }
      if (req.url === '/.git/config') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('[core]\n\trepositoryformatversion = 0\n');
        return;
      }
      if (req.url === '/backup.sql') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`CREATE TABLE users (id INT);\nINSERT INTO users VALUES (1, '${dbPassword}');`);
        return;
      }
      if (req.url === '/id_rsa') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(privateKeyBody);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const result = await exposedFilesCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('critical');
    expect(result.fixHint).toBeTruthy();
    expect(result.evidence).toContain('/.env');
    expect(result.evidence).toContain('/.git/config');
    expect(result.evidence).toContain('/backup.sql');
    expect(result.evidence).toContain('/id_rsa');
    expect(result.affectedTarget).toContain('/.env');

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain(dbPassword);
    expect(serialized).not.toContain('b3BlbnNzaC1rZXktdjEAAAA');
  });

  it('reports low severity when only package.json or composer.json is exposed and caps findings at 10', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/package.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'demo', dependencies: { express: '^4.18.0' } }));
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });

    const lowResult = await exposedFilesCheck.run(makeContext({ localUrl: url }));
    expect(lowResult.passed).toBe(false);
    expect(lowResult.severity).toBe('low');
    expect(lowResult.evidence).toContain('/package.json');

    const manyServer = await startMockServer((req, res) => {
      const path = req.url ?? '';
      if (path.startsWith('/crashbuddy-probe-')) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      if (path.includes('.env')) {
        res.writeHead(200);
        res.end('APP_ENV=production\n');
        return;
      }
      if (path === '/.git/config') {
        res.writeHead(200);
        res.end('[core]\n\tbare = false\n');
        return;
      }
      if (path === '/.git/HEAD') {
        res.writeHead(200);
        res.end('ref: refs/heads/main\n');
        return;
      }
      if (path === '/.DS_Store') {
        res.writeHead(200);
        res.end('Bud1\x00\x00');
        return;
      }
      if (path.endsWith('.sql')) {
        res.writeHead(200);
        res.end('CREATE TABLE demo (id INT);');
        return;
      }
      if (path.endsWith('.zip')) {
        res.writeHead(200);
        res.end('PK\x03\x04zipdata');
        return;
      }
      if (path.endsWith('info.php')) {
        res.writeHead(200);
        res.end('PHP Version 8.3.0');
        return;
      }
      if (path === '/package.json' || path === '/composer.json') {
        res.writeHead(200);
        res.end('{"dependencies":{"a":"1.0.0"},"require":{"php":"^8.2"}}');
        return;
      }
      res.writeHead(404);
      res.end('nope');
    });

    const cappedResult = await exposedFilesCheck.run(makeContext({ localUrl: manyServer.url }));
    expect(cappedResult.passed).toBe(false);
    expect(cappedResult.evidence).toContain('+5 more');
  });

  it('skips ignoredRoutes, neutralizes hostile responses, and handles a down server', async () => {
    const probed: string[] = [];
    const { url } = await startMockServer((req, res) => {
      const path = req.url ?? '';
      probed.push(path);
      if (path === '/.env.local') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('SECRET_VAL=\u001b[31m\u202Ehostile_secret_999\u0007\n');
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    const result = await exposedFilesCheck.run(
      makeContext({ localUrl: url, ignoredRoutes: ['/.env', '/.git/*'] }),
    );
    expect(probed).not.toContain('/.env');
    expect(probed).not.toContain('/.git/config');
    expect(probed).not.toContain('/.git/HEAD');
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    assertNoControlChars(result);
    expect(JSON.stringify(result)).not.toContain('hostile_secret_999');

    const closedUrl = await getClosedServerUrl();
    const downResult = await exposedFilesCheck.run(makeContext({ localUrl: closedUrl }));
    expect(downResult.passed).toBe(false);
    expect(downResult.severity).toBe('high');
    expect(downResult.summary).toContain('Failed to reach');
  });
});

describe('config/cookie-flags', () => {
  it('passes with an informational note when no cookies are set', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello');
    });

    const result = await cookieFlagsCheck.run(makeContext({ localUrl: url }));
    expect(result.id).toBe('config/cookie-flags');
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
    expect(result.summary.toLowerCase()).toContain('no set-cookie');
  });

  it('passes when auth cookies set HttpOnly + SameSite and non-auth cookies omit flags', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.setHeader('Set-Cookie', [
        'session_id=sec_val_123; Path=/; HttpOnly; SameSite=Lax',
        'theme=dark; Path=/',
      ]);
      res.writeHead(200);
      res.end('ok');
    });

    const result = await cookieFlagsCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('preserves multiple Set-Cookie headers (even with Expires commas) and never leaks cookie values', async () => {
    const sessionSecret = ['sess_secret_', 'tok_abc_998877'].join('');
    const jwtSecret = ['jwt_secret_', 'xyz_445566'].join('');
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        res.setHeader('Set-Cookie', [
          `session_id=${sessionSecret}; Expires=Wed, 21 Oct 2015 07:28:00 GMT; Path=/`,
          `auth_jwt=${jwtSecret}; Path=/; HttpOnly; SameSite=None`,
        ]);
        res.writeHead(200);
        res.end('home');
        return;
      }
      res.writeHead(200);
      res.end('route');
    });

    const result = await cookieFlagsCheck.run(
      makeContext({
        localUrl: url,
        discoveredRoutes: ['/login', '/dashboard'],
      }),
    );
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('medium');
    expect(result.fixHint).toBeTruthy();
    expect(result.evidence).toContain('session_id');
    expect(result.evidence).toContain('missing HttpOnly');
    expect(result.evidence).toContain('missing SameSite');
    expect(result.evidence).toContain('auth_jwt');
    expect(result.evidence).toContain('SameSite=None without Secure');
    expect(result.affectedTarget).toBe('/');

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(sessionSecret);
    expect(serialized).not.toContain(jwtSecret);
  });

  it('does not flag csrf cookies for HttpOnly, caps routes at 8 others, and checks Secure only for https:', async () => {
    const probed: string[] = [];
    const { url } = await startMockServer((req, res) => {
      probed.push(req.url ?? '');
      if (req.url === '/login') {
        res.setHeader('Set-Cookie', 'csrf_token=csrf_val_111; Path=/; SameSite=Lax');
      }
      res.writeHead(200);
      res.end('ok');
    });

    const routes = Array.from({ length: 12 }, (_, idx) => `/page-${String(idx + 1)}`);
    const result = await cookieFlagsCheck.run(
      makeContext({
        localUrl: url,
        discoveredRoutes: ['/', '/login', '/ignored-route', ...routes],
        ignoredRoutes: ['/ignored-route'],
      }),
    );

    expect(probed).not.toContain('/ignored-route');
    // `/` plus up to 8 other routes = 9 max
    expect(probed.length).toBeLessThanOrEqual(9);
    // The csrf cookie is meant to be readable by the page's JavaScript and has SameSite, so it is fine.
    expect(result.passed).toBe(true);
    expect(JSON.stringify(result)).not.toContain('csrf_val_111');

    // Direct check of HTTPS Secure requirement
    const parsed = parseSetCookieHeader('sid=abc; HttpOnly; SameSite=Lax');
    expect(parsed).toBeDefined();
    if (parsed !== undefined) {
      const httpFindings = evaluateCookie(parsed, '/', false);
      expect(httpFindings).toHaveLength(0);
      const httpsFindings = evaluateCookie(parsed, '/', true);
      expect(httpsFindings).toEqual([
        { path: '/', cookieName: 'sid', issue: 'missing Secure', severity: 'medium' },
      ]);
    }
  });

  it('sanitizes hostile cookie names and handles a down server without crashing', async () => {
    const cookieVal = ['hostile_cookie_', 'secret_777'].join('');
    const { url } = await startMockServer((req) => {
      const rawResponse = Buffer.concat([
        Buffer.from('HTTP/1.1 200 OK\r\nSet-Cookie: auth', 'latin1'),
        Buffer.from([0x9b]),
        Buffer.from(
          `31m_sid=${cookieVal}; Path=/\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok`,
          'latin1',
        ),
      ]);
      req.socket.end(rawResponse);
    });

    const result = await cookieFlagsCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain('\\u{9b}');
    assertNoControlChars(result);
    expect(JSON.stringify(result)).not.toContain(cookieVal);

    const parsedEvil = parseSetCookieHeader(`auth\u001b[31m_sid\u202E=${cookieVal}; Path=/`);
    expect(parsedEvil).toBeDefined();
    if (parsedEvil !== undefined) {
      const evaluated = evaluateCookie(parsedEvil, '/', false);
      expect(JSON.stringify(evaluated)).not.toContain('\u001b');
      expect(JSON.stringify(evaluated)).not.toContain('\u202E');
    }

    const closedUrl = await getClosedServerUrl();
    const downResult = await cookieFlagsCheck.run(makeContext({ localUrl: closedUrl }));
    expect(downResult.passed).toBe(false);
    expect(downResult.severity).toBe('high');
  });
});

describe('config/debug-pages', () => {
  it('passes against a clean server and against Spring Whitelabel without a trace', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/%zz') {
        res.writeHead(400, { 'content-type': 'text/html' });
        res.end('<html><body><h1>Whitelabel Error Page</h1><p>Bad Request</p></body></html>');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
    });

    const result = await debugPagesCheck.run(makeContext({ localUrl: url }));
    expect(result.id).toBe('config/debug-pages');
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('passes against a SPA-fallback server returning 200 home HTML everywhere', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!DOCTYPE html><html><body><div>Home Page</div></body></html>');
    });

    const result = await debugPagesCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(true);
    expect(result.severity).toBe('info');
  });

  it('flags exposed debug pages and stack traces as high without leaking page contents', async () => {
    const internalSecret = ['internal_debug_', 'token_4242'].join('');
    const { url } = await startMockServer((req, res) => {
      const path = req.url ?? '';
      if (path.startsWith('/crashbuddy-404-')) {
        res.writeHead(404, { 'content-type': 'text/html' });
        res.end(
          `<p>You're seeing this error because you have <code>DEBUG = True</code> in your Django settings. ${internalSecret}</p>`,
        );
        return;
      }
      if (path === '/%zz') {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`Error: boom ${internalSecret}\n    at Object.<anonymous> (/app/server.js:14:9)`);
        return;
      }
      if (path === '/console') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<title>Werkzeug Debugger</title><div>EVALEX_SECRET=${internalSecret}</div>`);
        return;
      }
      if (path === '/actuator') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ _links: { self: { href: 'http://localhost/actuator' } } }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    const result = await debugPagesCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    expect(result.fixHint).toBeTruthy();
    expect(result.evidence).toContain('Django DEBUG=True error page');
    expect(result.evidence).toContain('Node.js stack trace');
    expect(result.evidence).toContain('/console');
    expect(result.evidence).toContain('/actuator');
    expect(JSON.stringify(result)).not.toContain(internalSecret);
  });

  it('flags exposed Swagger UI / API docs as medium severity when no high debug pages exist', async () => {
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/swagger-ui.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><script>SwaggerUIBundle({})</script></html>');
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    const result = await debugPagesCheck.run(makeContext({ localUrl: url }));
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('medium');
    expect(result.evidence).toContain('/swagger-ui.html');
    expect(result.evidence).toContain('Swagger UI');
  });

  it('honors ignoredRoutes, neutralizes hostile responses, and handles a down server', async () => {
    const probed: string[] = [];
    const { url } = await startMockServer((req, res) => {
      const path = req.url ?? '';
      probed.push(path);
      if (path === '/debug') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('\u001b[31m\u202E<pre>Fatal error: boom in /var/www/app.php on line 9</pre>\u0007');
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    const result = await debugPagesCheck.run(
      makeContext({
        localUrl: url,
        ignoredRoutes: ['/console', '/__debug__/'],
      }),
    );
    expect(probed).not.toContain('/console');
    expect(probed).not.toContain('/__debug__/');
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('high');
    assertNoControlChars(result);

    const closedUrl = await getClosedServerUrl();
    const downResult = await debugPagesCheck.run(makeContext({ localUrl: closedUrl }));
    expect(downResult.passed).toBe(false);
    expect(downResult.severity).toBe('high');
  });
});

describe('config/cookie-flags duplicates', () => {
  it('reports the same cookie problem once, even when every page sets the cookie', async () => {
    const { url } = await startMockServer((_req, res) => {
      res.setHeader('Set-Cookie', 'sessionid=value_zzz; Path=/');
      res.writeHead(200);
      res.end('ok');
    });
    const result = await cookieFlagsCheck.run(
      makeContext({ localUrl: url, discoveredRoutes: ['/a', '/b', '/c'] }),
    );
    expect(result.passed).toBe(false);
    expect(result.evidence.match(/missing HttpOnly/g)).toHaveLength(1);
    expect(result.evidence.match(/missing SameSite/g)).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('value_zzz');
  });
});
