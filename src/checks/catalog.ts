import { sanitizeForTerminal } from '../core/terminal-text.js';
import type { CheckCategory, CheckPlugin } from '../types/check.js';
import { DEFAULT_CHECK_PLUGINS } from './index.js';

export interface CheckCatalogEntry {
  readonly id: string;
  readonly name: string;
  readonly category: CheckCategory;
  readonly description: string;
  readonly requiresServer: boolean;
}

const BUILTIN_CHECK_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'config/workspace-sanity':
    'Verifies target repository access, discovery metadata, and runner health.',
  'config/leaked-client-secrets':
    'Scans NEXT_PUBLIC_* env keys for accidental exposure of server-only secrets.',
  'auth/unprotected-server-actions':
    'Inspects Next.js Server Actions ("use server") for missing session/auth checks.',
  'auth/open-admin-routes':
    'Probes discovered admin pages and APIs unauthenticated for exposed 2xx access.',
  'auth/unverified-webhooks':
    'Sends unsigned payloads to payment webhook endpoints to detect missing signature checks.',
  'auth/fail-open-proxy-bypass':
    'Replays routes that answer 401/403/redirect with spoofable bypass headers (including ones your proxy/middleware reads) to catch fail-open auth.',
  'auth/rsc-overfetch-leak':
    'Audits Next.js HTML Flight chunks and RSC: 1 streams for serialized sensitive backend fields.',
  'auth/idor-cross-account':
    'Compares userA, userB, and unauthenticated GET responses on owned routes for IDOR leaks.',
  'auth/private-cache-headers':
    'Audits Cache-Control and Vary headers on authenticated GET API responses.',
  'concurrency/single-packet-race':
    'Synchronizes 15 raw TCP sockets 1 byte before completion to catch sub-millisecond TOCTOU races.',
  'concurrency/double-spend-race':
    'Fires concurrent bursts against stateful redemption/wallet/order endpoints for race conditions.',
  'concurrency/missing-rate-limit':
    'Bursts brute-force-sensitive auth endpoints to verify HTTP 429 rate-limit enforcement.',
  'config/cors-and-headers':
    'Audits CORS credential/wildcard combinations, X-Powered-By exposure, and security headers.',
  'chaos/malformed-json-stack-leak':
    'Sends broken/unexpected JSON payloads to mutation APIs to catch 5xx crashes and stack leaks.',
  'chaos/abrupt-tcp-disconnect':
    'Resets partial HTTP/1.1 TCP sockets mid-upload to expose wedged handlers and stream crashes.',
  'chaos/parser-and-redos-bombs':
    'Fires null-byte/Unicode, 250-level nested JSON, prototype-pollution, and ReDoS bombs.',
  'chaos/unbounded-payload-size':
    'Tests upload/body-accepting routes with oversized payloads against serverless size limits.',
  'concurrency/api-load-stability':
    'Runs bounded concurrency bursts across read routes to measure throughput, p99 latency, and errors.',
  'cage/read-only-filesystem':
    'Flags runtime writes outside os.tmpdir() and .next/ that crash with EROFS on serverless platforms.',
  'cage/outbound-api-chaos':
    'Injects upstream 503, 429, and latency stalls to expose unhandled 500 crashes and missing AbortSignal timeouts.',
  'cage/n-plus-one-waterfall':
    'Counts how often one request repeats the same external HTTP/fetch call (ids collapsed) to detect N+1 request waterfalls.',
  'cage/memory-and-event-loop':
    'Runs a 3-phase traffic wave inside a V8 heap cap to catch memory leaks, OOMs, and event-loop freezes.',
  'browser/page-health-and-hydration':
    'Renders public pages in headless Chromium to catch React hydration mismatches, JS crashes, and broken images.',
  'browser/client-bundle-leaks':
    'Scans loaded browser chunks, HTML/RSC payloads, storage, and cookies for exposed secret signatures.',
  'browser/interactive-ui-chaos':
    'Rage-clicks safe enabled buttons to uncover 5xx failures, JS crashes, and missing double-submit guards.',
  'browser/mobile-and-network-chaos':
    'Tests 390x844 mobile viewport overflow and UI crash resilience under simulated API 503 outages.',
  'browser/client-state-torture':
    'Tortures public pages with QuotaExceededError storage failures, UTC+14/UTC-10 timezones, and Slow-3G + 4x CPU.',
};

/**
 * Returns structured metadata for every registered check plugin.
 */
export function getRegisteredCheckCatalog(
  plugins: readonly CheckPlugin[] = DEFAULT_CHECK_PLUGINS,
): readonly CheckCatalogEntry[] {
  return plugins.map((plugin) => ({
    id: plugin.id,
    name: plugin.name,
    category: plugin.category,
    description: plugin.description ?? BUILTIN_CHECK_DESCRIPTIONS[plugin.id] ?? plugin.name,
    requiresServer: plugin.requiresServer,
  }));
}

/**
 * Returns true when the matching check plugin requires a running server to execute.
 */
export function checkRequiresServer(
  checkId: string,
  plugins: readonly CheckPlugin[] = DEFAULT_CHECK_PLUGINS,
): boolean {
  const plugin = plugins.find((candidate) => candidate.id === checkId);
  return plugin?.requiresServer === true;
}

/**
 * Formats all registered checks for `crashbuddy list` CLI output.
 */
export function formatCheckCatalog(entries: readonly CheckCatalogEntry[]): string {
  const maxIdWidth = entries.reduce((max, item) => Math.max(max, item.id.length), 0);
  const header = `Registered CrashBuddy Checks (${String(entries.length)}):`;
  const lines = entries.map((entry) => {
    const safeId = sanitizeForTerminal(entry.id).padEnd(maxIdWidth);
    const categoryTag = `[${entry.category.toUpperCase()}]`.padEnd(15);
    const safeDesc = sanitizeForTerminal(entry.description);
    return `  ${safeId}  ${categoryTag}  ${safeDesc}`;
  });
  return [header, ...lines].join('\n');
}
