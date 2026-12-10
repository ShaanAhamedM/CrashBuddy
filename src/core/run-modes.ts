import { createApiLoadStabilityCheck } from '../checks/load/api-load-stability.js';
import { createDoubleSpendRaceCheck } from '../checks/load/double-spend-race.js';
import type { CheckPlugin } from '../types/check.js';

export const RUN_MODES = ['quick', 'standard', 'crazy'] as const;
export type RunMode = (typeof RUN_MODES)[number];

export const DEFAULT_RUN_MODE: RunMode = 'standard';

export const RUN_MODE_SUMMARY: Readonly<Record<RunMode, string>> = {
  quick: 'file checks and fast probes only, no browser, Cage or fault tests (a couple of minutes)',
  standard: 'every check at normal strength (the default)',
  crazy: 'every check, with much heavier load and races. Can slow or crash a small machine',
};

/** Checks that take the longest. Quick mode leaves them out. */
const SLOW_CHECK_IDS: ReadonlySet<string> = new Set([
  'concurrency/api-load-stability',
  'concurrency/single-packet-race',
  'chaos/unbounded-payload-size',
]);

function isSlowCheck(plugin: CheckPlugin): boolean {
  return (
    plugin.category === 'browser' ||
    plugin.category === 'cage' ||
    plugin.id.startsWith('underneath/') ||
    plugin.id.startsWith('explorer/') ||
    SLOW_CHECK_IDS.has(plugin.id)
  );
}

/** Heavier versions of the load checks. They replace the normal ones by id. */
function crazyReplacements(): ReadonlyMap<string, CheckPlugin> {
  const heavy = [
    createApiLoadStabilityCheck({ connections: 120, durationSeconds: 15, maxApiTargets: 15 }),
    createDoubleSpendRaceCheck({ concurrency: 40 }),
  ];
  return new Map(heavy.map((plugin) => [plugin.id, plugin]));
}

/** Picks and tunes the checks for a mode. Standard returns the list unchanged. */
export function applyRunMode(
  plugins: readonly CheckPlugin[],
  mode: RunMode,
): readonly CheckPlugin[] {
  if (mode === 'quick') {
    return plugins.filter((plugin) => !isSlowCheck(plugin));
  }
  if (mode === 'crazy') {
    const replacements = crazyReplacements();
    return plugins.map((plugin) => replacements.get(plugin.id) ?? plugin);
  }
  return plugins;
}
