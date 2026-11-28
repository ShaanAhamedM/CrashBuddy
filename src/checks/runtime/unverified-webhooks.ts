import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs, materializeRoutePath, probeHttp, requireLocalUrl } from '../http-probe.js';

const CHECK_ID = 'auth/unverified-webhooks';

const FAKE_WEBHOOK_PAYLOAD = JSON.stringify({
  type: 'checkout.session.completed',
  data: {
    object: {
      userId: 'user-1',
    },
  },
});

function isWebhookPath(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => segment.toLowerCase().includes('webhook'));
}

/** Sends unsigned synthetic webhook events and fails if any webhook endpoint accepts them (2xx). */
export const unverifiedWebhooksCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unverified Webhook Endpoints',
  category: 'auth',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const webhookRoutes = ctx.discovery.apiRoutes.filter(
      (route) =>
        isWebhookPath(route.urlPath) &&
        (route.router === 'pages' || route.methods.includes('POST')),
    );

    if (webhookRoutes.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No POST webhook endpoints discovered.',
        evidence: 'Zero discovered API routes matched a webhook path supporting POST.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const accepted: string[] = [];
    const affectedPaths: string[] = [];
    const probeErrors: string[] = [];

    for (const route of webhookRoutes) {
      const targetPath = materializeRoutePath(route.urlPath);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: targetPath,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: FAKE_WEBHOOK_PAYLOAD,
        });

        if (res.status >= 200 && res.status < 300) {
          const preview = res.bodyText.slice(0, 140).replace(/\s+/g, ' ').trim();
          accepted.push(`POST ${targetPath} -> HTTP ${res.status} (${preview})`);
          affectedPaths.push(targetPath);
        }
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`POST ${targetPath}: ${detail}`);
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

    if (probeErrors.length === webhookRoutes.length) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: 'Failed to probe discovered webhook routes due to request errors.',
        evidence: probeErrors.join('; '),
        fixHint: 'Verify the target server is reachable and accepting POST requests.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${webhookRoutes.length} webhook endpoint(s) rejected unsigned requests.`,
      evidence: `Probed ${webhookRoutes.map((r) => `POST ${materializeRoutePath(r.urlPath)}`).join(', ')}.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
