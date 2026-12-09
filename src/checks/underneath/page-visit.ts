import { isSignalAborted } from '../../core/abort.js';
import type { CheckContext } from '../../types/check.js';
import { probeHttp } from '../http-probe.js';
import { looksLikeErrorTrace, type PageAnswer } from './fault-judge.js';
import { faultTimingsOf } from './timings.js';

const RECOVERY_POLL_MS = 500;

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** Visits one page and says what came back, without ever throwing for a failed visit. */
export async function visitPage(
  ctx: CheckContext,
  route: string,
  timeoutMs: number,
): Promise<PageAnswer> {
  try {
    const response = await probeHttp({
      baseUrl: ctx.localUrl ?? '',
      path: route,
      method: 'GET',
      timeoutMs,
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    return {
      kind: 'answered',
      status: response.status,
      durationMs: response.durationMs,
      leakedTrace: looksLikeErrorTrace(response.bodyText),
    };
  } catch (error: unknown) {
    if (isSignalAborted(ctx.signal)) {
      throw error;
    }
    const message = error instanceof Error ? error.message : '';
    return /timed out/i.test(message)
      ? { kind: 'no-answer', waitedMs: timeoutMs }
      : { kind: 'dropped' };
  }
}

export function isNormalAnswer(answer: PageAnswer): boolean {
  return answer.kind === 'answered' && answer.status < 500;
}

/** Waits for each page to answer normally again. Returns the pages that never did. */
export async function waitForPagesToRecover(
  ctx: CheckContext,
  routes: readonly string[],
): Promise<string[]> {
  const { recoveryWaitMs } = faultTimingsOf(ctx);
  const stuck = await Promise.all(
    routes.map(async (route) => {
      const deadline = performance.now() + recoveryWaitMs;
      for (;;) {
        const answer = await visitPage(ctx, route, Math.max(1_000, deadline - performance.now()));
        if (isNormalAnswer(answer)) {
          return undefined;
        }
        if (performance.now() >= deadline) {
          return route;
        }
        await sleep(RECOVERY_POLL_MS, ctx.signal);
      }
    }),
  );
  return stuck.filter((route): route is string => route !== undefined);
}
