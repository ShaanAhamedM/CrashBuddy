import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'auth/unverified-webhooks';

const FAKE_WEBHOOK_JSON_PAYLOAD = JSON.stringify({
  type: 'checkout.session.completed',
  data: {
    object: {
      userId: 'user-1',
    },
  },
});

const FAKE_WEBHOOK_FORM_PAYLOAD = 'event=checkout.session.completed&userId=user-1';

interface WebhookTarget {
  readonly method: string;
  readonly urlPath: string;
}

function isWebhookPath(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => segment.toLowerCase().includes('webhook'));
}

function selectWebhookMethod(route: DiscoveredApiRoute): string | undefined {
  if (route.router === 'pages' || route.methods.includes('POST')) {
    return 'POST';
  }
  if (route.methods.includes('PUT')) {
    return 'PUT';
  }
  return undefined;
}

function collectWebhookTargets(ctx: CheckContext): readonly WebhookTarget[] {
  const seen = new Set<string>();
  const targets: WebhookTarget[] = [];

  for (const route of ctx.discovery.apiRoutes) {
    if (!isWebhookPath(route.urlPath) || isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    const method = selectWebhookMethod(route);
    if (method === undefined) {
      continue;
    }
    const urlPath = materializeRoutePath(route.urlPath);
    const key = `${method} ${urlPath}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ method, urlPath });
    }
  }

  return targets;
}

function formatBodyPreview(bodyText: string, contentType: string | undefined): string {
  const compact = sanitizeForTerminal(bodyText.slice(0, 140)).replace(/\s+/g, ' ').trim();
  if (compact.length === 0) {
    return 'empty body';
  }
  const mediaType = contentType?.split(';')[0]?.trim();
  if (mediaType !== undefined && mediaType.length > 0 && !mediaType.includes('json')) {
    return `${sanitizeForTerminal(mediaType)}: ${compact}`;
  }
  return compact;
}

/** Sends unsigned synthetic webhook events and fails if any webhook endpoint accepts them (2xx). */
export const unverifiedWebhooksCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unverified Webhook Endpoints',
  category: 'auth',
  requiresServer: true,
  needsApiRoutes: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const targets = collectWebhookTargets(ctx);
    if (targets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No POST/PUT webhook endpoints discovered.',
        evidence: 'Zero discovered API routes matched a webhook path supporting POST or PUT.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const accepted: string[] = [];
    const affectedPaths: string[] = [];
    const probeErrors: string[] = [];

    for (const target of targets) {
      throwIfAborted(ctx.signal, 'Unverified webhooks check aborted.');
      const safePath = sanitizeForTerminal(target.urlPath);
      try {
        let res = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          headers: { 'content-type': 'application/json' },
          body: FAKE_WEBHOOK_JSON_PAYLOAD,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });

        // Some webhook providers (e.g., Twilio, Slack, form-encoded GitHub) reject JSON with 415
        // even when no signature verification exists; retry with form-urlencoded.
        if (res.status === 415) {
          throwIfAborted(ctx.signal, 'Unverified webhooks check aborted.');
          res = await probeHttp({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: target.method,
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: FAKE_WEBHOOK_FORM_PAYLOAD,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
        }
        throwIfAborted(ctx.signal, 'Unverified webhooks check aborted.');

        if (res.status >= 200 && res.status < 300) {
          const preview = formatBodyPreview(res.bodyText, res.headers['content-type']);
          accepted.push(`${target.method} ${safePath} -> HTTP ${res.status} (${preview})`);
          affectedPaths.push(safePath);
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${target.method} ${safePath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (accepted.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'critical',
        summary: `Found ${accepted.length} webhook endpoint(s) accepting unsigned events with 2xx status.`,
        evidence: accepted.join('; '),
        affectedTarget: affectedPaths.join(', '),
        fixHint:
          'Verify cryptographic webhook signatures (e.g., stripe.webhooks.constructEvent against raw request bytes) before trusting any webhook payload.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${probeErrors.length} of ${targets.length} discovered webhook route(s).`,
        evidence: probeErrors.join('; '),
        fixHint: 'Verify the target server is reachable and accepting webhook requests.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${targets.length} webhook endpoint(s) rejected unsigned requests.`,
      evidence: `Probed ${targets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
