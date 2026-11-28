import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext } from '../../types/check.js';
import {
  elapsedMs,
  parseHttpBaseUrl,
  requireLocalUrl,
  type LocalUrlRequirement,
} from '../http-probe.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

/** Returns true when hostname refers to a local loopback address (127.0.0.1, localhost, or ::1). */
export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Ensures load, burst, and large-payload checks only hit loopback hosts unless
 * `--allow-remote-load` (`ctx.allowRemoteLoad === true`) was explicitly passed.
 */
export function requireLoadTargetUrl(
  ctx: CheckContext,
  checkId: string,
  startedAt: number,
): LocalUrlRequirement {
  const req = requireLocalUrl(ctx, checkId, startedAt);
  if (!req.ok) {
    return req;
  }

  const parsed = parseHttpBaseUrl(req.localUrl);
  if (!isLoopbackHostname(parsed.hostname) && ctx.allowRemoteLoad !== true) {
    return {
      ok: false,
      skippedResult: {
        id: checkId,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: `Skipped load check against remote host "${sanitizeForTerminal(parsed.hostname)}" (pass --allow-remote-load to override).`,
        evidence:
          'Load and burst traffic is restricted to loopback hosts (127.0.0.1, localhost, ::1) unless --allow-remote-load is set.',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  return req;
}
