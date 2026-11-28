import type { CheckRegistry } from '../core/registry.js';
import type { CheckPlugin } from '../types/check.js';
import { corsAndHeadersCheck } from './runtime/cors-and-headers.js';
import { failOpenProxyBypassCheck } from './runtime/fail-open-proxy-bypass.js';
import { malformedJsonStackLeakCheck } from './runtime/malformed-json-stack-leak.js';
import { openAdminRoutesCheck } from './runtime/open-admin-routes.js';
import { unverifiedWebhooksCheck } from './runtime/unverified-webhooks.js';
import { sanityCheckPlugin } from './sanity.js';
import { leakedClientSecretsCheck } from './static/leaked-client-secrets.js';
import { unprotectedServerActionsCheck } from './static/unprotected-server-actions.js';

export const DEFAULT_CHECK_PLUGINS: readonly CheckPlugin[] = [
  sanityCheckPlugin,
  leakedClientSecretsCheck,
  unprotectedServerActionsCheck,
  openAdminRoutesCheck,
  unverifiedWebhooksCheck,
  failOpenProxyBypassCheck,
  malformedJsonStackLeakCheck,
  corsAndHeadersCheck,
];

/** Registers all built-in CrashTest check plugins on the given registry. */
export function registerDefaultChecks(registry: CheckRegistry): void {
  for (const plugin of DEFAULT_CHECK_PLUGINS) {
    registry.register(plugin);
  }
}
