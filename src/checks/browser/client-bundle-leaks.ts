import type { Page, Response } from 'playwright';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { writeScrubbedWarning } from '../../core/warnings.js';
import { waitWithTimeout } from '../../harness/process-tree.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, resolveSafeProbeUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  parseUrlOrUndefined,
  requireBrowserTarget,
  selectPublicPageRoutes,
  waitForNetworkIdleBounded,
  withIsolatedPage,
} from './launcher.js';
import {
  redactSecretsInText,
  scanTextForSecrets,
  type SecretFinding,
} from './secret-scanner.js';

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_MB = MAX_RESPONSE_BYTES / (1024 * 1024);
const MAX_EVIDENCE_FINDINGS = 20;
const ASSET_BODY_READ_TIMEOUT_MS = 3_000;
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

interface StorageSnapshotResult {
  readonly entries: readonly StorageSnapshotEntry[];
  readonly warnings: readonly string[];
}

function isScannableSameOriginAsset(
  res: Response,
  targetOrigin: string,
  ignoredRoutes?: readonly string[],
): boolean {
  const status = res.status();
  if (status >= 300 && status < 400) {
    return false;
  }

  const parsedUrl = parseUrlOrUndefined(res.url());
  if (
    parsedUrl === undefined ||
    parsedUrl.origin !== targetOrigin ||
    isRouteIgnored(parsedUrl.pathname, ignoredRoutes)
  ) {
    return false;
  }

  // Never attempt res.body() on Server-Sent Events streams, which remain open indefinitely.
  const contentType = res.headers()['content-type'] ?? '';
  if (/text\/event-stream/i.test(contentType)) {
    return false;
  }

  const resourceType = res.request().resourceType();
  const isNextChunk =
    parsedUrl.pathname.startsWith('/_next/static/') && parsedUrl.pathname.endsWith('.js');
  if (isNextChunk || SCANNABLE_RESOURCE_TYPES.has(resourceType)) {
    return true;
  }

  return /(?:javascript|ecmascript|html|x-component|json)/i.test(contentType);
}

async function inspectBrowserStorage(page: Page, route: string): Promise<StorageSnapshotResult> {
  return page.evaluate((currentRoute: string): StorageSnapshotResult => {
    function isStorageGlobal(value: unknown): value is BrowserStorageGlobal {
      return typeof value === 'object' && value !== null;
    }

    const entries: StorageSnapshotEntry[] = [];
    const warnings: string[] = [];
    const root: unknown = globalThis;
    if (!isStorageGlobal(root)) {
      return { entries, warnings };
    }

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
        const detail = storageError instanceof Error ? storageError.message : String(storageError);
        warnings.push(`${label} access denied on ${currentRoute}: ${detail}`);
      }
    };

    readStorage(root.localStorage, 'localStorage');
    readStorage(root.sessionStorage, 'sessionStorage');

    try {
      const cookie = root.document?.cookie ?? '';
      if (cookie.trim() !== '') {
        entries.push({
          source: `document.cookie on ${currentRoute}`,
          value: cookie,
        });
      }
    } catch (cookieError: unknown) {
      const detail = cookieError instanceof Error ? cookieError.message : String(cookieError);
      warnings.push(`document.cookie access denied on ${currentRoute}: ${detail}`);
    }

    return { entries, warnings };
  }, route);
}

export const clientBundleLeaksCheck: CheckPlugin = {
  id: 'browser/client-bundle-leaks',
  name: 'Client Bundle & Storage Secret Leak Check',
  category: 'browser',
  requiresServer: true,

  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const requirement = requireBrowserTarget(ctx, 'browser/client-bundle-leaks', startedAt);
    if (!requirement.ok) {
      return requirement.skippedResult;
    }

    const routes = selectPublicPageRoutes(ctx, 15);
    const targetOrigin = resolveSafeProbeUrl(requirement.localUrl, '/').origin;
    const scannedAssetUrls = new Set<string>();
    const unscannedAssetUrls = new Set<string>();
    const truncatedAssetUrls = new Set<string>();
    const allFindings: SecretFinding[] = [];
    const seenFindingKeys = new Set<string>();
    const navigationErrors: string[] = [];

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
      throwIfAborted(ctx.signal, 'Client bundle leaks check aborted.');
      const safeRoute = sanitizeForTerminal(route);
      await withIsolatedPage(ctx, async (page) => {
        const pendingAssetScans: Promise<void>[] = [];

        const onResponse = (res: Response): void => {
          if (isSignalAborted(ctx.signal)) {
            return;
          }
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
              unscannedAssetUrls.add(resUrl);
              return;
            }
          }

          const scanPromise = (async () => {
            try {
              let bodyBuffer: Buffer | undefined;
              const readCompleted = await waitWithTimeout(
                res.body().then((buf) => {
                  bodyBuffer = buf;
                }),
                ASSET_BODY_READ_TIMEOUT_MS,
              );
              if (!readCompleted || bodyBuffer === undefined) {
                unscannedAssetUrls.add(resUrl);
                return;
              }
              if (bodyBuffer.byteLength > MAX_RESPONSE_BYTES) {
                truncatedAssetUrls.add(resUrl);
              }
              const bounded =
                bodyBuffer.byteLength > MAX_RESPONSE_BYTES
                  ? bodyBuffer.subarray(0, MAX_RESPONSE_BYTES)
                  : bodyBuffer;
              const text = bounded.toString('utf8');
              const parsed = parseUrlOrUndefined(resUrl);
              const assetSource = parsed !== undefined ? parsed.pathname : resUrl;
              appendFindings(scanTextForSecrets(text, assetSource));
            } catch (readError: unknown) {
              const detail = readError instanceof Error ? readError.message : String(readError);
              if (!/closed|unavailable|evicted|protocol error|no resource with given identifier/i.test(detail)) {
                writeScrubbedWarning(
                  `Warning: failed to read browser response body: ${detail}`,
                  ctx.auth,
                );
              }
            }
          })();

          pendingAssetScans.push(scanPromise);
        };

        page.on('response', onResponse);

        const targetUrl = resolveSafeProbeUrl(requirement.localUrl, route);
        try {
          await page.goto(targetUrl.href, { waitUntil: 'domcontentloaded', timeout: 10_000 });
          await waitForNetworkIdleBounded(page, 2_500);
          await page.waitForTimeout(150);

          const snapshot = await inspectBrowserStorage(page, safeRoute);
          for (const entry of snapshot.entries) {
            appendFindings(scanTextForSecrets(entry.value, entry.source));
          }
          for (const warning of snapshot.warnings) {
            writeScrubbedWarning(`Warning: ${warning}`, ctx.auth);
          }
        } catch (navError: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw navError;
          }
          const detail = navError instanceof Error ? navError.message : String(navError);
          navigationErrors.push(`${safeRoute}: ${redactSecretsInText(detail)}`);
        } finally {
          page.off('response', onResponse);
          if (!isSignalAborted(ctx.signal)) {
            await Promise.allSettled(pendingAssetScans);
          }
        }
      });
    }

    if (allFindings.length > 0) {
      const evidenceLines = allFindings
        .slice(0, MAX_EVIDENCE_FINDINGS)
        .map(
          (finding) =>
            `[${finding.kind}] ${sanitizeForTerminal(finding.redacted)} in ${redactSecretsInText(finding.source)}`,
        );
      if (allFindings.length > MAX_EVIDENCE_FINDINGS) {
        evidenceLines.push(`...and ${String(allFindings.length - MAX_EVIDENCE_FINDINGS)} more.`);
      }
      if (navigationErrors.length > 0) {
        evidenceLines.push(`Navigation errors: ${navigationErrors.join('; ')}`);
      }
      const affectedSources = Array.from(
        new Set(allFindings.map((f) => redactSecretsInText(f.source))),
      );

      return {
        id: 'browser/client-bundle-leaks',
        passed: false,
        severity: 'critical',
        summary: `Exposed ${String(allFindings.length)} secret signature(s) in client-delivered assets or browser storage.`,
        evidence: evidenceLines.join('\n'),
        affectedTarget: affectedSources.join(', '),
        fixHint:
          'Remove secret keys from everything the browser downloads (including public environment variables such as NEXT_PUBLIC_*, VITE_* or REACT_APP_*), rotate the exposed credentials now, and use secrets only in server-side code.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (navigationErrors.length > 0) {
      return {
        id: 'browser/client-bundle-leaks',
        passed: false,
        severity: 'high',
        summary: `Failed to navigate ${String(navigationErrors.length)} of ${String(routes.length)} route(s) during client bundle secret scan.`,
        evidence: navigationErrors.join('; '),
        fixHint: 'Verify all public routes render reliably so client bundles and browser storage can be inspected.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: 'browser/client-bundle-leaks',
      passed: true,
      severity: 'info',
      summary: `Scanned ${String(scannedAssetUrls.size - unscannedAssetUrls.size)} loaded client asset(s) and browser storage across ${String(routes.length)} route(s) with zero leaked secret signatures.`,
      evidence: [
        `Clean routes checked: ${routes.map(sanitizeForTerminal).join(', ')}`,
        ...(unscannedAssetUrls.size > 0
          ? [
              `${String(unscannedAssetUrls.size)} asset(s) were over the ${String(MAX_RESPONSE_MB)} MB limit or too slow to read and were NOT scanned.`,
            ]
          : []),
        ...(truncatedAssetUrls.size > 0
          ? [
              `${String(truncatedAssetUrls.size)} asset(s) were larger than ${String(MAX_RESPONSE_MB)} MB; only the first ${String(MAX_RESPONSE_MB)} MB was scanned.`,
            ]
          : []),
      ].join('\n'),
      durationMs: elapsedMs(startedAt),
    };
  },
};
