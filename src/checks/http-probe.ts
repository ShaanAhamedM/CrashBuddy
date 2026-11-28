import type { CheckContext, CheckResult } from '../types/check.js';

export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export interface HttpProbeRequest {
  readonly baseUrl: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
}

export interface HttpProbeResponse {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodyText: string;
  readonly bodyTruncated: boolean;
  readonly durationMs: number;
}

export type LocalUrlRequirement =
  | { readonly ok: true; readonly localUrl: string }
  | { readonly ok: false; readonly skippedResult: CheckResult };

/** Returns whole elapsed milliseconds since startedAt. */
export function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(performance.now() - startedAt));
}

/** Materializes Next.js dynamic route segments into safe, concrete probe paths. */
export function materializeRoutePath(urlPath: string): string {
  const replaced = urlPath
    .replace(/\[\[\.\.\.[^\]]+\]\]/g, '')
    .replace(/\[\.\.\.[^\]]+\]/g, 'test')
    .replace(/\[[^\]]+\]/g, '1')
    .replace(/\/{2,}/g, '/');

  if (replaced === '') {
    return '/';
  }
  if (replaced.length > 1 && replaced.endsWith('/')) {
    return replaced.slice(0, -1);
  }
  return replaced;
}

/** Validates that ctx.localUrl is present, returning an info skipped CheckResult otherwise. */
export function requireLocalUrl(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): LocalUrlRequirement {
  const trimmed = ctx.localUrl?.trim();
  if (trimmed === undefined || trimmed === '') {
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'Skipped runtime check (no active server URL).',
        evidence: 'Run without --no-server or pass --url <url> to enable active HTTP probes.',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  return { ok: true, localUrl: trimmed };
}

function collectLowercaseHeaders(headers: Headers): Record<string, string> {
  const collected: Record<string, string> = {};
  headers.forEach((value, key) => {
    collected[key.toLowerCase()] = value;
  });
  return collected;
}

async function readBoundedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (body === null) {
    return { text: '', truncated: false };
  }

  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value.byteLength === 0) {
        continue;
      }

      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(Buffer.from(value.subarray(0, remaining)));
          totalBytes += remaining;
        }
        truncated = true;
        await reader.cancel('Response exceeded CrashTest probe body cap');
        break;
      }

      chunks.push(Buffer.from(value));
      totalBytes += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  return {
    text: Buffer.concat(chunks).toString('utf8'),
    truncated,
  };
}

/** Executes a single same-origin HTTP probe with manual redirects, strict timeout, and bounded body read. */
export async function probeHttp(req: HttpProbeRequest): Promise<HttpProbeResponse> {
  const base = new URL(req.baseUrl);
  const targetUrl = new URL(req.path, base);
  if (targetUrl.origin !== base.origin) {
    throw new Error(
      `Refusing cross-origin probe to "${targetUrl.href}" from base "${base.origin}".`,
    );
  }

  const timeoutMs = req.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxBodyBytes = req.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const startedAt = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`HTTP probe timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const response = await fetch(targetUrl, {
      method: req.method ?? 'GET',
      redirect: 'manual',
      ...(req.headers !== undefined ? { headers: req.headers } : {}),
      ...(req.body !== undefined ? { body: req.body } : {}),
      signal: controller.signal,
    });

    const { text, truncated } = await readBoundedBody(response.body, maxBodyBytes);

    return {
      url: targetUrl.toString(),
      status: response.status,
      headers: collectLowercaseHeaders(response.headers),
      bodyText: text,
      bodyTruncated: truncated,
      durationMs: elapsedMs(startedAt),
    };
  } finally {
    clearTimeout(timer);
  }
}
