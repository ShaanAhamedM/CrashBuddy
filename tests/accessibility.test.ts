import { afterEach, describe, expect, it } from 'vitest';
import {
  accessibilityCheck,
  groupViolations,
  readAxeViolations,
} from '../src/checks/browser/accessibility.js';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import type { CheckContext } from '../src/types/check.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';
import { cleanupMockServers, startMockServer } from './helpers/mock-server.js';

const activeSessions: BrowserSession[] = [];

afterEach(async () => {
  for (const session of activeSessions.splice(0)) {
    await session.close();
  }
  await cleanupMockServers();
});

function ctxFor(url: string, session: BrowserSession, routes: readonly string[]): CheckContext {
  return {
    targetPath: '/tmp/a11y-app',
    localUrl: url,
    browserSession: session,
    discoveredRoutes: routes,
    discovery: createEmptyDiscovery('/tmp/a11y-app'),
  };
}

describe('readAxeViolations', () => {
  it('keeps critical, serious and moderate problems and drops minor or malformed ones', () => {
    const violations = readAxeViolations({
      violations: [
        {
          id: 'image-alt',
          impact: 'critical',
          help: 'Images must have alternative text',
          helpUrl: 'https://x/image-alt?application=axeAPI',
          count: 2,
          example: 'img.hero',
        },
        {
          id: 'region',
          impact: 'minor',
          help: 'Content in landmarks',
          helpUrl: '',
          count: 4,
          example: '',
        },
        { id: 'label', impact: 'serious', help: 'Form elements must have labels', count: 0 },
        'not a rule',
        { id: 'odd', impact: 'unknown', count: 1 },
      ],
    });
    expect(violations).toEqual([
      {
        ruleId: 'image-alt',
        impact: 'critical',
        help: 'Images must have alternative text',
        helpUrl: 'https://x/image-alt',
        count: 2,
        example: 'img.hero',
      },
    ]);
    expect(readAxeViolations(null)).toEqual([]);
  });

  it('groups the same problem across pages, worst first', () => {
    const rule = (ruleId: string, impact: 'serious' | 'moderate', count: number) => ({
      ruleId,
      impact,
      help: ruleId,
      helpUrl: '',
      count,
      example: '',
    });
    const grouped = groupViolations([
      {
        route: '/',
        violations: [rule('heading-order', 'moderate', 1), rule('label', 'serious', 1)],
      },
      { route: '/signup', violations: [rule('label', 'serious', 3)] },
    ]);
    expect(grouped.map((item) => [item.ruleId, item.count, item.routes])).toEqual([
      ['label', 4, ['/', '/signup']],
      ['heading-order', 1, ['/']],
    ]);
  });
});

describe('accessibilityCheck in a real browser', () => {
  it('passes a well-built page and reports missing labels, alt text and names on a bad one', async () => {
    const { url } = await startMockServer((req, res) => {
      const page = (body: string): void => {
        res.writeHead(200, {
          'content-type': 'text/html',
          // Strict pages must still be scannable.
          'content-security-policy': "default-src 'self'",
        });
        res.end(
          `<!doctype html><html lang="en"><head><title>Shop</title></head><body><main>${body}</main></body></html>`,
        );
      };
      if (req.url === '/') {
        page('<h1>Shop</h1><label for="q">Search</label><input id="q"><button>Go</button>');
        return;
      }
      if (req.url === '/bad') {
        page('<h1>Sign up</h1><img src="/pic.png"><input type="email"><button></button>');
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const session = createBrowserSession();
    activeSessions.push(session);

    const good = await accessibilityCheck.run(ctxFor(url, session, ['/']));
    expect(good.passed, good.evidence).toBe(true);
    expect(good.skipped).toBeUndefined();

    const bad = await accessibilityCheck.run(ctxFor(url, session, ['/bad']));
    expect(bad.passed).toBe(false);
    expect(bad.severity).toBe('medium');
    expect(bad.affectedTarget).toBe('/bad');
    expect(bad.evidence).toContain('Images must have alternative text');
    expect(bad.evidence).toContain('Form elements must have labels');
    expect(bad.evidence).toContain('Buttons must have discernible text');
  }, 90_000);

  it('is skipped when browser checks are turned off', async () => {
    const result = await accessibilityCheck.run({
      targetPath: '/tmp/a11y-app',
      localUrl: 'http://127.0.0.1:9',
      skipBrowser: true,
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery('/tmp/a11y-app'),
    });
    expect(result.skipped).toBe(true);
  });
});
