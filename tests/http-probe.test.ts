import { afterEach, describe, expect, it } from 'vitest';
import {
  materializeRoutePath,
  probeHttp,
  requireLocalUrl,
  resolveSafeProbeUrl,
} from '../src/checks/http-probe.js';
import { isRouteIgnored, parseIgnoreRoutesOption } from '../src/checks/route-filter.js';
import type { CheckContext } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

afterEach(async () => {
  await cleanupMockServers();
});

describe('resolveSafeProbeUrl and materializeRoutePath', () => {
  it('blocks non-http(s) protocols, cross-origin overrides, backslashes, control chars, and basePath escapes', () => {
    expect(() => resolveSafeProbeUrl('file:///etc/passwd', '/')).toThrowError(/Unsupported protocol/);
    expect(() => resolveSafeProbeUrl('http://127.0.0.1:3000', '//evil.example/admin')).toThrowError(
      /cross-origin/,
    );
    expect(() =>
      resolveSafeProbeUrl('http://127.0.0.1:3000', 'https://169.254.169.254/latest/meta-data/'),
    ).toThrowError(/cross-origin/);
    expect(() => resolveSafeProbeUrl('http://127.0.0.1:3000', '/\\evil.example')).toThrowError(
      /unsafe probe path/,
    );
    expect(() => resolveSafeProbeUrl('http://127.0.0.1:3000', '/admin\r\nX-Inject: 1')).toThrowError(
      /unsafe probe path/,
    );
    expect(() =>
      resolveSafeProbeUrl('http://127.0.0.1:3000/app', '/../../etc/passwd'),
    ).toThrowError(/escapes base path/);
  });

  it('preserves Next.js basePath prefixes cleanly when joining probe paths', () => {
    expect(resolveSafeProbeUrl('http://127.0.0.1:3000/app', '/api/users').href).toBe(
      'http://127.0.0.1:3000/app/api/users',
    );
    expect(resolveSafeProbeUrl('http://127.0.0.1:3000/app/', '/').href).toBe(
      'http://127.0.0.1:3000/app/',
    );
    expect(resolveSafeProbeUrl('http://127.0.0.1:3000', 'admin').href).toBe(
      'http://127.0.0.1:3000/admin',
    );
  });

  it('materializes dynamic Next.js segments and always enforces a leading slash', () => {
    expect(materializeRoutePath('/admin/[id]')).toBe('/admin/1');
    expect(materializeRoutePath('admin/[id]')).toBe('/admin/1');
    expect(materializeRoutePath('/docs/[[...slug]]')).toBe('/docs');
    expect(materializeRoutePath('/files/[...path]')).toBe('/files/test');
    expect(materializeRoutePath('/[[...slug]]')).toBe('/');
  });
});

describe('probeHttp safety guards', () => {
  it('validates timeoutMs and maxBodyBytes options upfront', async () => {
    await expect(
      probeHttp({ baseUrl: 'http://127.0.0.1:3000', path: '/', timeoutMs: 0 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      probeHttp({ baseUrl: 'http://127.0.0.1:3000', path: '/', timeoutMs: Number.NaN }),
    ).rejects.toThrowError(RangeError);
    await expect(
      probeHttp({ baseUrl: 'http://127.0.0.1:3000', path: '/', maxBodyBytes: -1 }),
    ).rejects.toThrowError(RangeError);
    await expect(
      probeHttp({ baseUrl: 'http://127.0.0.1:3000', path: '/', maxBodyBytes: Number.NaN }),
    ).rejects.toThrowError(RangeError);
  });

  it('caps oversized streaming bodies, sends connection: close, and aborts hanging servers on timeout', async () => {
    let seenConnectionHeader: string | undefined;
    const { url } = await startMockServer((req, res) => {
      seenConnectionHeader = req.headers['connection'];
      if (req.url === '/large') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('A'.repeat(200_000));
        return;
      }
      if (req.url === '/hang') {
        // Deliberately never respond to test probe timeout.
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });

    const largeRes = await probeHttp({
      baseUrl: url,
      path: '/large',
      maxBodyBytes: 128,
    });
    expect(seenConnectionHeader).toBe('close');
    expect(largeRes.bodyTruncated).toBe(true);
    expect(largeRes.bodyText.length).toBe(128);

    await expect(
      probeHttp({
        baseUrl: url,
        path: '/hang',
        timeoutMs: 120,
      }),
    ).rejects.toThrowError(/timed out|abort/i);
  });

  it('returns a high-severity failure from requireLocalUrl when localUrl has an invalid protocol', () => {
    const ctx: CheckContext = {
      targetPath: '/tmp/app',
      localUrl: 'file:///etc/passwd',
      discoveredRoutes: [],
      discovery: createEmptyDiscovery('/tmp/app'),
    };
    const req = requireLocalUrl(ctx, 'test/check', performance.now());
    expect(req.ok).toBe(false);
    if (!req.ok) {
      expect(req.skippedResult.passed).toBe(false);
      expect(req.skippedResult.severity).toBe('high');
      expect(req.skippedResult.evidence).toContain('Unsupported protocol');
    }
  });
});

describe('route ignore filtering (--ignore-routes)', () => {
  it('parses comma-separated and repeated values and matches exact, wildcard, and dynamic routes', () => {
    const patterns = parseIgnoreRoutesOption([
      'api/reset, /api/internal/* ',
      '/api/reset/',
      '/admin/[id]',
      '',
    ]);
    expect(patterns).toEqual(['/api/reset', '/api/internal/*', '/admin/[id]']);

    expect(isRouteIgnored('/api/reset', patterns)).toBe(true);
    expect(isRouteIgnored('/api/reset/', patterns)).toBe(true);
    expect(isRouteIgnored('/api/internal', patterns)).toBe(true);
    expect(isRouteIgnored('/api/internal/jobs/cleanup', patterns)).toBe(true);
    expect(isRouteIgnored('/api/internal-other', patterns)).toBe(false);
    expect(isRouteIgnored('/admin/[id]', patterns)).toBe(true);
    expect(isRouteIgnored('/admin/1', patterns)).toBe(false);
    expect(isRouteIgnored('/api/feedback', patterns)).toBe(false);
  });
});
