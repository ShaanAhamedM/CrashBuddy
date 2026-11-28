import { isIPv4, isIPv6 } from 'node:net';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext } from '../../types/check.js';
import {
  elapsedMs,
  parseHttpBaseUrl,
  requireLocalUrl,
  type LocalUrlRequirement,
} from '../http-probe.js';

const IPV4_MAPPED_LOOPBACK_RE = /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/i;

function isIpv6Loopback(rawIpv6: string): boolean {
  if (!isIPv6(rawIpv6)) {
    return false;
  }
  try {
    const canonical = new URL(`http://[${rawIpv6}]/`).hostname.toLowerCase();
    return canonical === '[::1]' || IPV4_MAPPED_LOOPBACK_RE.test(canonical);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return false;
    }
    throw error;
  }
}

/**
 * Returns true strictly when `hostname` refers to a local loopback address:
 * - `localhost` (or FQDN `localhost.`)
 * - IPv4 `127.0.0.0/8` (e.g. `127.0.0.1`, `127.0.0.2`)
 * - IPv6 `::1` (including expanded forms) and IPv4-mapped `::ffff:127.0.0.0/8`
 * Rejects malformed brackets, lookalike domains (`localhost.evil.com`), and unspecified addresses (`0.0.0.0`, `::`).
 */
export function isLoopbackHostname(hostname: string): boolean {
  const trimmed = hostname.trim().toLowerCase();
  if (trimmed.length === 0) {
    return false;
  }

  // Only unwrap matching IPv6 brackets `[...]` when the interior is a valid IPv6 literal.
  const hasOpen = trimmed.startsWith('[');
  const hasClose = trimmed.endsWith(']');
  if (hasOpen || hasClose) {
    if (!hasOpen || !hasClose) {
      return false;
    }
    return isIpv6Loopback(trimmed.slice(1, -1));
  }

  if (trimmed === 'localhost' || trimmed === 'localhost.') {
    return true;
  }

  if (isIPv4(trimmed)) {
    return trimmed.startsWith('127.');
  }

  return isIpv6Loopback(trimmed);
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
          'Load and burst traffic is restricted to loopback hosts (localhost, 127.0.0.0/8, ::1) unless --allow-remote-load is set.',
        durationMs: elapsedMs(startedAt),
      },
    };
  }

  return req;
}
