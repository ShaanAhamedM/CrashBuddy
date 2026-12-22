import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserSession, type BrowserSession } from '../src/checks/browser/launcher.js';
import {
  judgePageSpeed,
  pageSpeedCheck,
  SPEED_LIMITS,
  type PageSpeedSample,
} from '../src/checks/browser/page-speed.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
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

const CLEAN: PageSpeedSample = {
  route: '/',
  lcpMs: 400,
  cls: 0,
  loadLongTasksMs: [60],
  scrollFrameGapsMs: Array.from({ length: 90 }, () => 16),
  scrollLongTasksMs: [],
  images: [{ url: 'http://127.0.0.1/logo.png', bytes: 20_000, naturalWidth: 200, shownWidth: 100 }],
  scriptBytes: 300_000,
  isDevBundle: false,
};

function ctxFor(url: string, session: BrowserSession, routes: readonly string[]): CheckContext {
  return {
    targetPath: '/tmp/speed-app',
    localUrl: url,
    browserSession: session,
    discoveredRoutes: routes,
    discovery: createEmptyDiscovery('/tmp/speed-app'),
  };
}

/** A real, uncompressed 32-bit picture, so its size on the wire is exactly what we ask for. */
function makeBmp(width: number, height: number): Buffer {
  const pixelBytes = width * height * 4;
  const file = Buffer.alloc(54 + pixelBytes, 0x80);
  file.write('BM', 0, 'latin1');
  file.writeUInt32LE(file.length, 2);
  file.writeUInt32LE(0, 6);
  file.writeUInt32LE(54, 10);
  file.writeUInt32LE(40, 14);
  file.writeInt32LE(width, 18);
  file.writeInt32LE(height, 22);
  file.writeUInt16LE(1, 26);
  file.writeUInt16LE(32, 28);
  file.writeUInt32LE(0, 30);
  file.writeUInt32LE(pixelBytes, 34);
  file.fill(0, 38, 54);
  return file;
}

describe('judgePageSpeed', () => {
  it('finds nothing on a fast, steady page', () => {
    expect(judgePageSpeed(CLEAN)).toEqual([]);
  });

  it('does not report a layout shift score that shows as 0.10', () => {
    expect(judgePageSpeed({ ...CLEAN, cls: 0.1004 })).toEqual([]);
    expect(judgePageSpeed({ ...CLEAN, cls: 0.106 })).toHaveLength(1);
  });

  it('grades slow main content and layout jumps like Google does', () => {
    const slow = judgePageSpeed({ ...CLEAN, lcpMs: 3_000, cls: 0.15 });
    expect(slow.map((issue) => issue.severity)).toEqual(['low', 'low']);
    const verySlow = judgePageSpeed({ ...CLEAN, lcpMs: 5_000, cls: 0.4 });
    expect(verySlow.map((issue) => issue.severity)).toEqual(['medium', 'medium']);
    expect(verySlow[0]?.text).toContain('5.0 s');
    expect(verySlow[1]?.text).toContain('0.40');
  });

  it('reports freezes while loading and stutter while scrolling', () => {
    const issues = judgePageSpeed({
      ...CLEAN,
      loadLongTasksMs: [1_200],
      scrollFrameGapsMs: [16, 150, 16, 150, 160, 170, 180],
    });
    expect(issues.map((issue) => issue.text)).toEqual([
      '/: the page froze for 1.2 s while loading, so clicks and scrolling did nothing',
      '/: scrolling and animations stutter (5 slow frame(s), worst 180 ms)',
    ]);
    expect(issues[0]?.severity).toBe('medium');
  });

  it('flags heavy images and images far wider than they are shown', () => {
    const issues = judgePageSpeed({
      ...CLEAN,
      images: [
        { url: 'http://127.0.0.1/hero.jpg', bytes: 3_500_000, naturalWidth: 0, shownWidth: 0 },
        {
          url: 'http://127.0.0.1/a/thumb.png?v=2',
          bytes: 400_000,
          naturalWidth: 3_000,
          shownWidth: 300,
        },
        // Twice as wide is fine: sharp screens need it.
        { url: 'http://127.0.0.1/ok.png', bytes: 400_000, naturalWidth: 600, shownWidth: 300 },
      ],
    });
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({ severity: 'medium' });
    expect(issues[0]?.text).toContain('/hero.jpg is 3.5 MB');
    expect(issues[1]?.text).toContain('/a/thumb.png?v=2 is 3000 px wide but shown at 300 px');
  });

  it('judges JavaScript size only for production builds', () => {
    const heavy = { ...CLEAN, scriptBytes: SPEED_LIMITS.heavyScriptBytes + 1 };
    expect(judgePageSpeed(heavy)).toHaveLength(1);
    expect(judgePageSpeed({ ...heavy, isDevBundle: true })).toEqual([]);
  });

  it('counts toward the Performance part of the score', () => {
    expect(getScoreAreaForCheckId(pageSpeedCheck.id)).toBe('performance');
  });
});

describe('pageSpeedCheck in a real browser', () => {
  it('passes a light page and catches layout jumps, a freeze and a heavy image', async () => {
    const heavyImage = makeBmp(750, 500);
    const { url } = await startMockServer((req, res) => {
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><html><body><h1>Light page</h1><p>Hello.</p></body></html>');
        return;
      }
      if (req.url === '/heavy') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(
          [
            '<!doctype html><html><body style="margin:0">',
            '<div id="top"></div>',
            '<div style="height:600px;background:#eee"><h1>Shop</h1><p>Products below.</p></div>',
            '<img src="/big.bmp" width="200" height="100" alt="banner">',
            '<script>',
            'window.addEventListener("load", function () {',
            // A banner pushed in after load moves everything down: a layout shift.
            '  setTimeout(function () { document.getElementById("top").style.height = "400px"; }, 50);',
            // Then a second of busy script work: the page freezes.
            '  setTimeout(function () { var end = Date.now() + 1200; while (Date.now() < end) {} }, 150);',
            '});',
            '</script></body></html>',
          ].join(''),
        );
        return;
      }
      if (req.url === '/big.bmp') {
        res.writeHead(200, { 'content-type': 'image/bmp' });
        res.end(heavyImage);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    const session = createBrowserSession();
    activeSessions.push(session);

    const light = await pageSpeedCheck.run(ctxFor(url, session, ['/']));
    expect(light.passed, light.evidence).toBe(true);
    expect(light.skipped).toBeUndefined();

    const heavy = await pageSpeedCheck.run(ctxFor(url, session, ['/heavy']));
    expect(heavy.passed).toBe(false);
    expect(heavy.severity).toBe('medium');
    expect(heavy.affectedTarget).toBe('/heavy');
    expect(heavy.evidence).toContain('the layout jumps around while loading');
    expect(heavy.evidence).toContain('the page froze for');
    expect(heavy.evidence).toContain('image /big.bmp is 1.5 MB');
  }, 90_000);

  it('is skipped when browser checks are turned off', async () => {
    const result = await pageSpeedCheck.run({
      targetPath: '/tmp/speed-app',
      localUrl: 'http://127.0.0.1:9',
      skipBrowser: true,
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery('/tmp/speed-app'),
    });
    expect(result.skipped).toBe(true);
  });
});
