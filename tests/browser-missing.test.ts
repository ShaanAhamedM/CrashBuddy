import { chromium } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accessibilityCheck } from '../src/checks/browser/accessibility.js';
import {
  BrowserLaunchError,
  createBrowserSession,
  explainBrowserLaunchFailure,
} from '../src/checks/browser/launcher.js';
import { pageHealthAndHydrationCheck } from '../src/checks/browser/page-health-and-hydration.js';
import { pageSpeedCheck } from '../src/checks/browser/page-speed.js';
import { runAudit } from '../src/core/audit-runner.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

// What Playwright says when the browser was never downloaded (shortened).
const NOT_INSTALLED =
  "browserType.launch: Executable doesn't exist at C:\\Users\\me\\ms-playwright\\chromium_headless_shell-1260\\chrome.exe\n" +
  'Looks like Playwright was just installed or updated.\n' +
  'Please run the following command to download new browsers:\n\n    npx playwright install';

const MISSING_LIBRARIES =
  'browserType.launch: Host system is missing dependencies to run browsers.\n' +
  'Please install them with the following command:\n\n    sudo npx playwright install-deps';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupTempDirs();
});

describe('explainBrowserLaunchFailure', () => {
  it('tells a first-time user to install Chromium', () => {
    expect(explainBrowserLaunchFailure(new Error(NOT_INSTALLED))).toBe(
      'the Chromium test browser is not installed. Run "npx playwright install chromium" once, then run CrashBuddy again.',
    );
  });

  it('points at the system libraries, not the browser, when those are what is missing', () => {
    const reason = explainBrowserLaunchFailure(new Error(MISSING_LIBRARIES));
    expect(reason).toContain('missing system libraries');
    expect(reason).toContain('npx playwright install-deps chromium');
  });

  it('keeps only the first line of any other launch error, cut to a readable length', () => {
    const reason = explainBrowserLaunchFailure(
      new Error(`spawn EPERM ${'x'.repeat(400)}\nstack line`),
    );
    expect(reason.startsWith('Chromium could not start (spawn EPERM')).toBe(true);
    expect(reason).not.toContain('stack line');
    expect(reason.length).toBeLessThan(320);
  });
});

describe('BrowserSession.start', () => {
  it('rejects with a BrowserLaunchError that carries the plain reason', async () => {
    vi.spyOn(chromium, 'launch').mockRejectedValue(new Error(NOT_INSTALLED));
    const session = createBrowserSession();
    const outcome = await session.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(outcome).toBeInstanceOf(BrowserLaunchError);
    expect((outcome as BrowserLaunchError).reason).toContain('npx playwright install chromium');
    await session.close();
  });
});

describe('runAudit without a working Chromium', () => {
  it('skips every browser check with one clear message instead of reporting crashes', async () => {
    const launchSpy = vi.spyOn(chromium, 'launch').mockRejectedValue(new Error(NOT_INSTALLED));
    const dir = await createTempDir();
    await writeFixtureFiles(dir, { 'index.html': '<h1>static site</h1>' });
    const warnings: string[] = [];

    const audit = await runAudit({
      targetDir: dir,
      plugins: [pageHealthAndHydrationCheck, accessibilityCheck, pageSpeedCheck],
      onWarn: (message) => warnings.push(message),
    });

    expect(launchSpy).toHaveBeenCalledTimes(1);
    expect(audit.results).toHaveLength(3);
    for (const result of audit.results) {
      expect(result.passed).toBe(true);
      expect(result.skipped).toBe(true);
      expect(result.severity).toBe('info');
      expect(result.summary).toContain('npx playwright install chromium');
    }
    const browserWarnings = warnings.filter((message) =>
      message.includes('Browser checks skipped'),
    );
    expect(browserWarnings).toHaveLength(1);
  }, 60_000);
});
