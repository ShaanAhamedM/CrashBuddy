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
