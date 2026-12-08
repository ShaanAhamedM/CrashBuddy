import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import {
  elapsedMs,
  materializeRoutePath,
  probeHttp,
  resolveSafeProbeUrl,
} from '../http-probe.js';
import { requireLoadTargetUrl } from '../load/local-guard.js';
import { isRouteIgnored } from '../route-filter.js';
import {
  connectRawSocket,
  destroySocketAbruptly,
  formatHttpHostHeader,
  writeBufferAndDrain,
  type RawSocket,
} from './raw-tcp-http.js';

const CHECK_ID = 'chaos/abrupt-tcp-disconnect';
const MAX_MUTABLE_ROUTES = 5;
const SOCKETS_PER_ROUTE = 3;
const CLAIMED_CONTENT_LENGTH = 4_096;
const PARTIAL_BODY_BYTES = 512;
const DISCONNECT_DELAY_MS = 40;
const POST_RESET_SETTLE_MS = 250;
const SOCKET_TIMEOUT_MS = 3_000;

const MUTABLE_METHODS = ['POST', 'PUT', 'PATCH'] as const;
const DISCONNECT_CRASH_RE =
  /ERR_STREAM_PREMATURE_CLOSE|UnhandledPromiseRejection|unhandledRejection|uncaughtException|ERR_UNHANDLED_REJECTION|\bTypeError\b/i;

interface MutableTarget {
  readonly method: string;
  readonly urlPath: string;
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function createAbortError(signal: AbortSignal | undefined): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return new Error(
    typeof reason === 'string' && reason.trim() !== ''
      ? reason
      : 'Abrupt TCP disconnect check aborted.',
  );
}

function collectMutableMethod(route: DiscoveredApiRoute): string | undefined {
  if (route.router === 'pages') {
    return 'POST';
  }
  return MUTABLE_METHODS.find((method) => route.methods.includes(method));
}

function collectTargets(ctx: CheckContext): readonly MutableTarget[] {
  const targets: MutableTarget[] = [];
  const seen = new Set<string>();

  for (const route of ctx.discovery.apiRoutes) {
    if (targets.length >= MAX_MUTABLE_ROUTES) {
      break;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    const method = collectMutableMethod(route);
    if (method === undefined) {
      continue;
    }
    const urlPath = materializeRoutePath(route.urlPath);
    if (!seen.has(urlPath)) {
      seen.add(urlPath);
      targets.push({ method, urlPath });
    }
  }

  return targets;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(createAbortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildPartialHttpRequest(targetUrl: URL, method: string): Buffer {
  const requestTarget = `${targetUrl.pathname || '/'}${targetUrl.search}`;
  const headerBlock = [
    `${method} ${requestTarget} HTTP/1.1`,
    `Host: ${formatHttpHostHeader(targetUrl)}`,
    'Connection: close',
    'Content-Type: application/json',
    `Content-Length: ${String(CLAIMED_CONTENT_LENGTH)}`,
    '',
    '',
  ].join('\r\n');
  const partialPrefix = '{"partial":"';
  const partialBody = `${partialPrefix}${'x'.repeat(PARTIAL_BODY_BYTES - partialPrefix.length)}`;
  return Buffer.concat([Buffer.from(headerBlock, 'latin1'), Buffer.from(partialBody, 'ascii')]);
}

function selectLivenessPath(ctx: CheckContext): string {
  if (!isRouteIgnored('/', ctx.ignoredRoutes)) {
    return '/';
  }
  const altPage = ctx.discovery.pageRoutes.find(
    (route) => !route.isDynamic && !isRouteIgnored(route.urlPath, ctx.ignoredRoutes),
  );
  return altPage?.urlPath ?? '/';
}

/**
 * Simulates abrupt mobile/client TCP disconnects mid-POST upload to detect wedged handlers,
 * `ERR_STREAM_PREMATURE_CLOSE` crashes, or unhandled promise rejections.
 */
export const abruptTcpDisconnectCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Abrupt TCP Ghost-Disconnect Chaos',
  category: 'chaos',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets = collectTargets(ctx);
    if (targets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No mutable POST/PUT/PATCH API routes discovered for abrupt TCP disconnect testing.',
        evidence: 'Zero eligible mutable API routes found.',
        durationMs: elapsedMs(startedAt),
      };
    }

    // Snapshot entry identities rather than array length so ServerLogSpy ring-buffer wraparound
    // at capacity (2,000 lines) never drops newly emitted post-disconnect crash logs.
    const baselineEntries = new Set(ctx.serverLogs?.getLines() ?? []);
    const baselineCrashes = new Set(ctx.serverLogs?.getCrashIndicators() ?? []);
    const socketErrors: string[] = [];
    const openedSockets: RawSocket[] = [];
    let disconnectedCount = 0;

    try {
      for (const target of targets) {
        if (isSignalAborted(ctx.signal)) {
          throw createAbortError(ctx.signal);
        }

        const targetUrl = resolveSafeProbeUrl(req.localUrl, target.urlPath);
        const partialRequest = buildPartialHttpRequest(targetUrl, target.method);
        const routeSockets: RawSocket[] = [];

        const connectOutcomes = await Promise.allSettled(
          Array.from({ length: SOCKETS_PER_ROUTE }, async () => {
            const socket = await connectRawSocket(targetUrl, {
              timeoutMs: SOCKET_TIMEOUT_MS,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            });
            openedSockets.push(socket);
            routeSockets.push(socket);
            await writeBufferAndDrain(socket, partialRequest, {
              timeoutMs: SOCKET_TIMEOUT_MS,
              ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
            });
          }),
        );

        if (isSignalAborted(ctx.signal)) {
          throw createAbortError(ctx.signal);
        }

        for (const outcome of connectOutcomes) {
          if (outcome.status === 'rejected') {
            const detail =
              outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
            socketErrors.push(
              `${target.method} ${sanitizeForTerminal(target.urlPath)}: ${sanitizeForTerminal(detail)}`,
            );
          }
        }

        if (routeSockets.length > 0) {
          await sleep(DISCONNECT_DELAY_MS, ctx.signal);
          for (const socket of routeSockets) {
            destroySocketAbruptly(socket);
            disconnectedCount += 1;
          }
        }
      }

      if (disconnectedCount > 0) {
        await sleep(POST_RESET_SETTLE_MS, ctx.signal);
      }
    } finally {
      for (const socket of openedSockets) {
        destroySocketAbruptly(socket);
      }
    }

    if (isSignalAborted(ctx.signal)) {
      throw createAbortError(ctx.signal);
    }

    if (disconnectedCount === 0 && socketErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Abrupt TCP disconnect check could not connect any probe socket across ${targets.length} route(s).`,
        evidence: socketErrors.slice(0, 6).join('; '),
        affectedTarget: targets
          .map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`)
          .join(', '),
        fixHint: 'Verify the target server accepts TCP connections on the configured host and port.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const livenessPath = selectLivenessPath(ctx);
    let livenessFailure: string | undefined;
    try {
      const healthRes = await probeHttp({
        baseUrl: req.localUrl,
        path: livenessPath,
        method: 'GET',
        timeoutMs: 5_000,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });
      if (healthRes.status >= 500) {
        livenessFailure = `GET ${sanitizeForTerminal(livenessPath)} returned HTTP ${healthRes.status} after abrupt disconnects`;
      }
    } catch (healthErr: unknown) {
      if (isSignalAborted(ctx.signal)) {
        throw healthErr;
      }
      const detail = healthErr instanceof Error ? healthErr.message : String(healthErr);
      livenessFailure = `GET ${sanitizeForTerminal(livenessPath)} failed after abrupt disconnects (${sanitizeForTerminal(detail)})`;
    }

    const newLines = (ctx.serverLogs?.getLines() ?? []).filter(
      (entry) => !baselineEntries.has(entry),
    );
    const matchingNewLines = newLines.filter((entry) =>
      DISCONNECT_CRASH_RE.test(sanitizeForTerminal(entry.line)),
    );
    const newCrashIndicators = (ctx.serverLogs?.getCrashIndicators() ?? []).filter(
      (entry) => !baselineCrashes.has(entry),
    );
    const combinedCrashLines = Array.from(
      new Set([...matchingNewLines, ...newCrashIndicators].map((e) => sanitizeForTerminal(e.line))),
    );

    if (livenessFailure !== undefined || combinedCrashLines.length > 0) {
      const reasons: string[] = [];
      if (livenessFailure !== undefined) {
        reasons.push(livenessFailure);
      }
      if (combinedCrashLines.length > 0) {
        reasons.push(
          `${combinedCrashLines.length} server crash log(s): ${combinedCrashLines.slice(0, 3).join(' | ')}`,
        );
      }

      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Server became unresponsive or threw unhandled errors after abrupt mid-request TCP disconnects across ${targets.length} route(s).`,
        evidence: reasons.join('; '),
        affectedTarget: targets
          .map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`)
          .join(', '),
        fixHint:
          'Wrap request.json() / request.text() / stream consumers in try/catch blocks and attach error/close cleanup handlers so aborted client sockets never crash the server.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `Server survived ${disconnectedCount} abrupt TCP disconnect(s) across ${targets.length} mutable route(s) cleanly.`,
      evidence: [
        `Reset ${disconnectedCount} partial socket(s) on: ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}; post-attack GET ${sanitizeForTerminal(livenessPath)} succeeded.`,
        ...(socketErrors.length > 0
          ? [`Early write notices: ${socketErrors.slice(0, 3).join('; ')}`]
          : []),
      ].join(' '),
      durationMs: elapsedMs(startedAt),
    };
  },
};
