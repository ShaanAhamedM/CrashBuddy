import type { CheckRegistry } from '../core/registry.js';
import type { CheckPlugin } from '../types/check.js';
import { idorCrossAccountCheck } from './auth/idor-cross-account.js';
import { privateCacheHeadersCheck } from './auth/private-cache-headers.js';
import { accessibilityCheck } from './browser/accessibility.js';
import { clientBundleLeaksCheck } from './browser/client-bundle-leaks.js';
import { clientStateTortureCheck } from './browser/client-state-torture.js';
import { interactiveUiChaosCheck } from './browser/interactive-ui-chaos.js';
import { mobileAndNetworkChaosCheck } from './browser/mobile-and-network-chaos.js';
import { pageHealthAndHydrationCheck } from './browser/page-health-and-hydration.js';
import { pageSpeedCheck } from './browser/page-speed.js';
import { memoryAndEventLoopCheck } from './cage/memory-and-event-loop.js';
import { nPlusOneWaterfallCheck } from './cage/n-plus-one-waterfall.js';
import { outboundApiChaosCheck } from './cage/outbound-api-chaos.js';
import { readOnlyFilesystemCheck } from './cage/read-only-filesystem.js';
import { brokenLinksCheck } from './explorer/broken-links.js';
import { clickErrorsCheck } from './explorer/click-errors.js';
import { formSubmissionCheck } from './explorer/form-submission.js';
import { journeysCheck } from './explorer/journeys.js';
import { journeysUnderLoadCheck } from './explorer/journeys-under-load.js';
import { apiLoadStabilityCheck } from './load/api-load-stability.js';
import { doubleSpendRaceCheck } from './load/double-spend-race.js';
import { missingRateLimitCheck } from './load/missing-rate-limit.js';
import { unboundedPayloadSizeCheck } from './load/unbounded-payload-size.js';
import { cookieFlagsCheck } from './runtime/cookie-flags.js';
import { corsAndHeadersCheck } from './runtime/cors-and-headers.js';
import { debugPagesCheck } from './runtime/debug-pages.js';
import { exposedFilesCheck } from './runtime/exposed-files.js';
import { failOpenProxyBypassCheck } from './runtime/fail-open-proxy-bypass.js';
import { malformedJsonStackLeakCheck } from './runtime/malformed-json-stack-leak.js';
import { openAdminRoutesCheck } from './runtime/open-admin-routes.js';
import { unverifiedWebhooksCheck } from './runtime/unverified-webhooks.js';
import { RULE_CHECK_PLUGINS } from '../rules/index.js';
import { sanityCheckPlugin } from './sanity.js';
import { committedEnvFilesCheck } from './project/committed-env-files.js';
import { debugModeOnCheck } from './project/debug-mode-on.js';
import { dependencyHygieneCheck } from './project/dependency-hygiene.js';
import { dockerfileRisksCheck } from './project/dockerfile-risks.js';
import { hardcodedSecretsCheck } from './project/hardcoded-secrets.js';
import { hiddenFromSearchEnginesCheck } from './project/hidden-from-search.js';
import { secretsInGitHistoryCheck } from './project/secrets-in-git-history.js';
import { supabaseRowLevelSecurityCheck } from './project/supabase-rls.js';
import { vulnerableDependenciesCheck } from './project/vulnerable-dependencies.js';
import { missingGitignoreCheck } from './project/missing-gitignore.js';
import { leakedClientSecretsCheck } from './static/leaked-client-secrets.js';
import { aiEndpointWithoutLimitsCheck } from './static/ai-endpoint-without-limits.js';
import { unprotectedServerActionsCheck } from './static/unprotected-server-actions.js';
import { abruptTcpDisconnectCheck } from './torture/abrupt-tcp-disconnect.js';
import { parserAndRedosBombsCheck } from './torture/parser-and-redos-bombs.js';
import { rscOverfetchLeakCheck } from './torture/rsc-overfetch-leak.js';
import { singlePacketRaceCheck } from './torture/single-packet-race.js';
import { restartRecoveryCheck } from './underneath/restart-recovery.js';
import {
  dependencyDownCheck,
  dependencySlowCheck,
  outsideServiceBadAnswersCheck,
  outsideServiceErrorsCheck,
  outsideServiceSlowCheck,
  recoveryCheck,
} from './underneath/service-faults.js';

export const DEFAULT_CHECK_PLUGINS: readonly CheckPlugin[] = [
  sanityCheckPlugin,
  leakedClientSecretsCheck,
  committedEnvFilesCheck,
  missingGitignoreCheck,
  hardcodedSecretsCheck,
  secretsInGitHistoryCheck,
  vulnerableDependenciesCheck,
  dockerfileRisksCheck,
  debugModeOnCheck,
  dependencyHygieneCheck,
  hiddenFromSearchEnginesCheck,
  supabaseRowLevelSecurityCheck,
  // Cheap checks written as data (src/rules). They only read files, so they run with the other file checks.
  ...RULE_CHECK_PLUGINS,
  unprotectedServerActionsCheck,
  aiEndpointWithoutLimitsCheck,
  openAdminRoutesCheck,
  unverifiedWebhooksCheck,
  failOpenProxyBypassCheck,
  rscOverfetchLeakCheck,
  idorCrossAccountCheck,
  privateCacheHeadersCheck,
  // Stateful concurrency checks run before malformed-JSON chaos fuzzing so wallet/resource state is intact.
  singlePacketRaceCheck,
  doubleSpendRaceCheck,
  missingRateLimitCheck,
  corsAndHeadersCheck,
  exposedFilesCheck,
  cookieFlagsCheck,
  debugPagesCheck,
  malformedJsonStackLeakCheck,
  abruptTcpDisconnectCheck,
  parserAndRedosBombsCheck,
  unboundedPayloadSizeCheck,
  apiLoadStabilityCheck,
  readOnlyFilesystemCheck,
  outboundApiChaosCheck,
  nPlusOneWaterfallCheck,
  memoryAndEventLoopCheck,
  pageHealthAndHydrationCheck,
  pageSpeedCheck,
  accessibilityCheck,
  clientBundleLeaksCheck,
  interactiveUiChaosCheck,
  mobileAndNetworkChaosCheck,
  clientStateTortureCheck,
  brokenLinksCheck,
  clickErrorsCheck,
  formSubmissionCheck,
  journeysCheck,
  journeysUnderLoadCheck,
  // These break things underneath the app and stop it for a restart, so they run last.
  outsideServiceErrorsCheck,
  outsideServiceBadAnswersCheck,
  outsideServiceSlowCheck,
  dependencyDownCheck,
  dependencySlowCheck,
  recoveryCheck,
  restartRecoveryCheck,
];

/** Registers all built-in CrashBuddy check plugins on the given registry. */
export function registerDefaultChecks(registry: CheckRegistry): void {
  for (const plugin of DEFAULT_CHECK_PLUGINS) {
    registry.register(plugin);
  }
}
