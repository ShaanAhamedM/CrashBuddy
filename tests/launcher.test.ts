import { EventEmitter } from 'node:events';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserSession } from '../src/checks/browser/launcher.js';

function createFakeBrowser(): Browser {
  const fakePage = Object.assign(new EventEmitter(), {
    setDefaultNavigationTimeout: () => undefined,
    setDefaultTimeout: () => undefined,
    isClosed: () => false,
  });
  const fakeContext = Object.assign(new EventEmitter(), {
    newPage: async () => fakePage as unknown as Page,
    close: async () => undefined,
  });
  const fakeBrowser = Object.assign(new EventEmitter(), {
    newContext: async () => fakeContext as unknown as BrowserContext,
    isConnected: () => true,
    close: async () => undefined,
  });
  return fakeBrowser as unknown as Browser;
}

describe('createBrowserSession', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects promptly when cancelled during Chromium start, then still closes the late browser', async () => {
    const lateBrowser = createFakeBrowser();
    const closeSpy = vi.spyOn(lateBrowser, 'close');
    let releaseLaunch: (browser: Browser) => void = () => undefined;
    const launchSpy = vi.spyOn(chromium, 'launch').mockReturnValueOnce(
      new Promise<Browser>((resolveLaunch) => {
        releaseLaunch = resolveLaunch;
      }),
    );

    const session = createBrowserSession();
    const controller = new AbortController();
    const pending = session.withPage(async () => 'never runs', undefined, controller.signal);
    // Observe the rejection right away so it is never reported as unhandled.
    const outcome = pending.then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );

    await vi.waitFor(() => {
      expect(launchSpy).toHaveBeenCalledTimes(1);
    });
    controller.abort(new Error('user pressed ctrl-c'));

    // The caller gets the answer before Chromium has even finished starting.
    expect(await outcome).toMatch(/abort|cancel|ctrl-c/i);

    // Chromium finishes starting after the cancel: closing the session must still shut it down.
    releaseLaunch(lateBrowser);
    await session.close();
    expect(closeSpy).toHaveBeenCalled();
  });

  it('launches a fresh Chromium when the previous one disconnected (crashed) mid-run', async () => {
    const firstBrowser = createFakeBrowser();
    const secondBrowser = createFakeBrowser();
    const launchSpy = vi
      .spyOn(chromium, 'launch')
      .mockResolvedValueOnce(firstBrowser)
      .mockResolvedValueOnce(secondBrowser);

    const session = createBrowserSession();
    try {
      await session.withPage(async () => 'first');
      expect(launchSpy).toHaveBeenCalledTimes(1);

      // Reusing the same browser must not relaunch.
      await session.withPage(async () => 'again');
      expect(launchSpy).toHaveBeenCalledTimes(1);

      (firstBrowser as unknown as EventEmitter).emit('disconnected');

      await session.withPage(async () => 'after crash');
      expect(launchSpy).toHaveBeenCalledTimes(2);
    } finally {
      await session.close();
    }
  });
});
