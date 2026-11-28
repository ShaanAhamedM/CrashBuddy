import type { Page, Response } from 'playwright';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';
import { type SecretFinding, scanTextForSecrets } from './secret-scanner.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const SCANNABLE_RESOURCE_TYPES = new Set(['script', 'document', 'fetch', 'xhr']);

interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
}

interface BrowserStorageGlobal {
  readonly localStorage?: StorageLike;
  readonly sessionStorage?: StorageLike;
  readonly document?: {
    readonly cookie?: string;
  };
}

interface StorageSnapshotEntry {
  readonly source: string;
  readonly value: string;
}

function isScannableSameOriginAsset(res: Response, targetOrigin: string, ignoredRoutes?: readonly string[]): boolean {
  const status = res.status();
  if (status >= 300 && status < 400) {
    return false;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(res.url());
  } catch (urlError: unknown) {
    void urlError;
    return false;
  }

  if (parsedUrl.origin !== targetOrigin || isRouteIgnored(parsedUrl.pathname, ignoredRoutes)) {
    return false;
  }

  const resourceType = res.request().resourceType();
  const isNextChunk = parsedUrl.pathname.startsWith('/_next/static/') && parsedUrl.pathname.endsWith('.js');
  if (isNextChunk || SCANNABLE_RESOURCE_TYPES.has(resourceType)) {
    return true;
  }

  const contentType = res.headers()['content-type'] ?? '';
  return /(?:javascript|ecmascript|html|x-component|json)/i.test(contentType);
}

async function inspectBrowserStorage(page: Page, route: string): Promise<readonly StorageSnapshotEntry[]> {
  return page.evaluate((currentRoute: string) => {
    const scope = globalThis as unknown as BrowserStorageGlobal;
    const entries: StorageSnapshotEntry[] = [];

    const readStorage = (storage: StorageLike | undefined, label: string): void => {
      if (storage === undefined) {
        return;
      }
      try {
        for (let i = 0; i < storage.length; i += 1) {
          const key = storage.key(i);
          if (key === null) {
            continue;
          }
          const val = storage.getItem(key);
          if (val !== null && val !== '') {
            entries.push({
              source: `${label}[${key}] on ${currentRoute}`,
              value: `${key}=${val}`,
            });
          }
        }
      } catch (storageError: unknown) {
        void storageError;
      }
    };

    readStorage(scope.localStorage, 'localStorage');
    readStorage(scope.sessionStorage, 'sessionStorage');

    try {
      const cookie = scope.document?.cookie ?? '';
      if (cookie.trim() !== '') {
        entries.push({
          source: `document.cookie on ${currentRoute}`,
          value: cookie,
        });
      }
    } catch (cookieError: unknown) {
      void cookieError;
    }

    return entries;
  }, route);
}

export const clientBundleLeaksCheck: CheckPlugin = {
  id: 'browser/client-bundle-leaks',
  name: 'Client Bundle & Storage Secret Leak Check',
  category: 'browser',

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/client-bundle-leaks', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;
    const scannedAssetUrls = new Set<string>();
    const allFindings: SecretFinding[] = [];
    const seenFindingKeys = new Set<string>();

    const appendFindings = (items: readonly SecretFinding[]): void => {
      for (const item of items) {
        const key = `${item.kind}|${item.source}|${item.redacted}`;
        if (!seenFindingKeys.has(key)) {
          seenFindingKeys.add(key);
          allFindings.push(item);
        }
      }
    };

    for (const route of routes) {
      await withIsolatedPage(ctx, async (page) => {
        const pendingAssetScans: Promise<void>[] = [];

        page.on('response', (res: Response) => {
          if (!isScannableSameOriginAsset(res, targetOrigin, ctx.ignoredRoutes)) {
            return;
          }
          const resUrl = res.url();
          if (scannedAssetUrls.has(resUrl)) {
            return;
          }
          scannedAssetUrls.add(resUrl);

          const lengthHeader = res.headers()['content-length'];
          if (lengthHeader !== undefined) {
            const declaredBytes = Number.parseInt(lengthHeader, 10);
            if (Number.isFinite(declaredBytes) && declaredBytes > MAX_RESPONSE_BYTES) {
              return;
            }
          }

          const scanPromise = (async () => {
            try {
              const bodyBuffer = await res.body();
              const bounded =
                bodyBuffer.byteLength > MAX_RESPONSE_BYTES
                  ? bodyBuffer.subarray(0, MAX_RESPONSE_BYTES)
                  : bodyBuffer;
              const text = bounded.toString('utf8');
              const pathname = new URL(resUrl).pathname;
              appendFindings(scanTextForSecrets(text, pathname));
            } catch (readError: unknown) {
              const detail = readError instanceof Error ? readError.message : String(readError);
              if (!/closed|unavailable|evicted|protocol error/i.test(detail)) {
                process.stderr.write(
                  `Warning: failed to read browser response body: ${sanitizeForTerminal(detail)}\n`,
                );
              }
            }
          })();

          pendingAssetScans.push(scanPromise);
        });

        const targetUrl = resolveSafeProbeUrl(requirement.localUrl, route);
        try {
          await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          await waitForNetworkIdleBounded(page, 2_500);
          await page.waitForTimeout(150);

          const storageEntries = await inspectBrowserStorage(page, route);
          for (const entry of storageEntries) {
            appendFindings(scanTextForSecrets(entry.value, entry.source));
          }
        } finally {
          await Promise.allSettled(pendingAssetScans);
        }
      });
    }

    if (allFindings.length === 0) {
      return {
        id: 'browser/client-bundle-leaks',
        passed: true,
        severity: 'info',
        summary: `Scanned ${String(scannedAssetUrls.size)} loaded client asset(s) and browser storage across ${String(routes.length)} route(s) with zero leaked secret signatures.`,
        evidence: `Clean routes checked: ${routes.join(', ')}`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const evidenceLines = allFindings
      .slice(0, 20)
      .map((finding) => `[${finding.kind}] ${finding.redacted} in ${sanitizeForTerminal(finding.source)}`);
    const affectedSources = Array.from(new Set(allFindings.map((f) => sanitizeForTerminal(f.source))));

    return {
      id: 'browser/client-bundle-leaks',
      passed: false,
      severity: 'critical',
      summary: `Exposed ${String(allFindings.length)} secret signature(s) in client-delivered assets or browser storage.`,
      evidence: evidenceLines.join('\n'),
      affectedTarget: affectedSources.join(', '),
      fixHint:
        'Remove secret keys from client components and NEXT_PUBLIC_* environment variables immediately, rotate the exposed credentials, and access secrets only inside server-only handlers or Server Actions.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
