import { EventEmitter } from 'node:events';
import { chromium, type Browser, type BrowserContext, type Dialog, type Page } from 'playwright';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createBrowserSession, withIsolatedPage } from '../src/checks/browser/launcher.js';
import { scrubWarningText, setWarningSink, writeScrubbedWarning } from '../src/core/warnings.js';
import type { AuthConfig } from '../src/types/auth.js';
import { createEmptyDiscovery } from '../src/types/discovery.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('scrubWarningText and writeScrubbedWarning', () => {
  it('preserves normal non-secret warning text verbatim with a single trailing newline', () => {
    const chunks: string[] = [];
    const spy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: string | Uint8Array): boolean => {
        chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      });

    writeScrubbedWarning('Warning: failed to close popup page: Protocol error');
    writeScrubbedWarning('Warning: timed out after 3000ms detaching CDP session.\n');
    spy.mockRestore();

    expect(chunks).toEqual([
      'Warning: failed to close popup page: Protocol error\n',
      'Warning: timed out after 3000ms detaching CDP session.\n',
    ]);
  });

  it('redacts secret signatures, inline Authorization headers, URL credentials/queries, configured auth secrets, and terminal escapes', () => {
    const auth: AuthConfig = {
      userA: {
        headers: {
          Authorization: 'Bearer cfg_bearer_secret_1111',
          Cookie: 'session_id=cfg_cookie_secret_2222',
          'X-Api-Key': 'cfg_custom_secret_3333',
        },
      },
    };

    const raw =
      'Warning: failure with sk_live_FAKE_WARN_KEY_9876543210, ' +
      'Authorization: Bearer inline_bearer_4444, ' +
      '{"Authorization":"Bearer json_bearer_5555"}, ' +
      'raw=cfg_custom_secret_3333 cookie=cfg_cookie_secret_2222 ' +
      'https://alice:url_pw_6666@127.0.0.1:3000/cb?code=oauth_7777#frag_8888 \u001b[31mred\nline2';

    const scrubbed = scrubWarningText(raw, auth);

    for (const secret of [
      'sk_live_FAKE_WARN_KEY_9876543210',
      'inline_bearer_4444',
      'json_bearer_5555',
      'cfg_custom_secret_3333',
      'cfg_cookie_secret_2222',
      'url_pw_6666',
      'oauth_7777',
      'frag_8888',
    ]) {
      expect(scrubbed).not.toContain(secret);
    }

    expect(scrubbed).toContain('sk_live_***10');
    expect(scrubbed).toContain('Authorization: [REDACTED]');
    expect(scrubbed).toContain('"Authorization":"[REDACTED]"');
    expect(scrubbed).toContain('https://[REDACTED]@127.0.0.1:3000/cb?code=[REDACTED]#[REDACTED]');
    expect(scrubbed).toContain('\\u{1b}[31mred\\u{a}line2');
  });
});

describe('launcher.ts stderr warning redaction', () => {
  it('redacts sk_live_* and Authorization header values in Chromium startup cleanup warnings even without auth in scope', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    let rejectLaunch: ((reason: Error) => void) | undefined;
    vi.spyOn(chromium, 'launch').mockImplementationOnce(
      () =>
        new Promise<Browser>((_resolve, reject) => {
          rejectLaunch = reject;
        }),
    );

    const fakeStripeKey = 'sk_live_FAKE_LAUNCH_SECRET_1234567890';
    const fakeBearer = 'launch_bearer_secret_token_9999';

    const session = createBrowserSession();
    const withPagePromise = session.withPage(async () => 'ok').catch(() => 'failed');
    const closePromise = session.close();

    rejectLaunch?.(
      new Error(
        `Browser failed: ${fakeStripeKey} Authorization: Bearer ${fakeBearer} https://u:pw_launch@127.0.0.1/?token=qs_launch`,
      ),
    );
    await Promise.all([withPagePromise, closePromise]);

    const output = stderrChunks.join('');
    expect(output).toContain('Warning: Chromium failed during startup cleanup:');
    expect(output).not.toContain(fakeStripeKey);
    expect(output).not.toContain(fakeBearer);
    expect(output).not.toContain('pw_launch');
    expect(output).not.toContain('qs_launch');
    expect(output).toContain('sk_live_***90');
    expect(output).toContain('Authorization: [REDACTED]');
    expect(output).toContain('token=[REDACTED]');
  });

  it('redacts secrets and ctx.auth credentials in dialog dismiss and BrowserContext cleanup warnings via withIsolatedPage', async () => {
    const stderrChunks: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array): boolean => {
      stderrChunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    });

    const fakeStripeKey = 'sk_live_FAKE_PAGE_SECRET_0987654321';
    const bearerSecret = 'launcher_ctx_bearer_secret_7777';
    const customAuthToken = 'launcher_ctx_custom_token_6666';

    const pageEmitter = new EventEmitter();
    const fakePageStub = Object.assign(pageEmitter, {
      setDefaultNavigationTimeout: () => undefined,
      setDefaultTimeout: () => undefined,
      isClosed: () => false,
    });

    const contextEmitter = new EventEmitter();
    const fakeContextStub = Object.assign(contextEmitter, {
      newPage: async () => fakePageStub as unknown as Page,
      close: async () => {
        throw new Error(
          `context close failed with ${fakeStripeKey}, Authorization: Bearer ${bearerSecret}, token=${customAuthToken}`,
        );
      },
    });

    const fakeBrowserStub = {
      newContext: async () => fakeContextStub as unknown as BrowserContext,
      isConnected: () => true,
      on: () => undefined,
      close: async () => undefined,
    };

    vi.spyOn(chromium, 'launch').mockResolvedValueOnce(fakeBrowserStub as unknown as Browser);

    const ctx = {
      targetPath: '/tmp/fake-app',
      localUrl: 'http://127.0.0.1:3000',
      discoveredRoutes: ['/'],
      discovery: createEmptyDiscovery('/tmp/fake-app'),
      auth: {
        userA: {
          headers: {
            Authorization: `Bearer ${bearerSecret}`,
            'X-Session-Secret': customAuthToken,
          },
        },
      },
    };

    await expect(
      withIsolatedPage(ctx, async (page) => {
        const fakeDialog = {
          dismiss: async () => {
            throw new Error(
              `dialog error: ${fakeStripeKey} Authorization: Bearer ${bearerSecret} ${customAuthToken}`,
            );
          },
        };
        (page as unknown as EventEmitter).emit('dialog', fakeDialog as unknown as Dialog);
        // Allow the rejected dialog.dismiss() microtask to log before throwing.
        await Promise.resolve();
        await Promise.resolve();
        throw new Error('simulated page action failure');
      }),
    ).rejects.toThrow('simulated page action failure');

    const output = stderrChunks.join('');
    expect(output).toContain('Warning: failed to dismiss dialog:');
    expect(output).toContain('Warning: BrowserContext cleanup failed:');
    expect(output).not.toContain(fakeStripeKey);
    expect(output).not.toContain(bearerSecret);
    expect(output).not.toContain(customAuthToken);
    expect(output).toContain('sk_live_***21');
    expect(output).toContain('Authorization: [REDACTED]');
  });
});

describe('setWarningSink', () => {
  it('sends scrubbed warnings to the sink instead of stderr until it is released', () => {
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const held: string[] = [];

    const release = setWarningSink((line) => held.push(line));
    writeScrubbedWarning('Authorization: Bearer abc123secret failed');
    expect(held).toHaveLength(1);
    expect(held[0]?.endsWith('\n')).toBe(true);
    expect(held[0]).not.toContain('abc123secret');
    expect(stderrSpy).not.toHaveBeenCalled();

    release();
    writeScrubbedWarning('back to normal');
    expect(held).toHaveLength(1);
    expect(stderrSpy).toHaveBeenCalledTimes(1);
  });
});
