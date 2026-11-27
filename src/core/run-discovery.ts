import { discoverNextJsProject } from '../discovery/nextjs.js';
import { createEmptyDiscovery, type DiscoveredProject } from '../types/discovery.js';

export interface DiscoveryOutcome {
  readonly discovery: DiscoveredProject;
  /** Diagnostic message when discovery crashed and an empty fallback was used. */
  readonly failure?: string;
}

export type DiscoverFn = (targetPath: string) => Promise<DiscoveredProject>;

function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return `Non-Error value thrown: ${String(error)}`;
  }
  const cause = error.cause instanceof Error ? ` (cause: ${error.cause.message})` : '';
  return `${error.name}: ${error.message}${cause}`;
}

/**
 * Runs project discovery without ever rejecting, so a discovery crash cannot take
 * down the whole CLI run. On failure an empty discovery is returned with a diagnostic.
 */
export async function runDiscoverySafely(
  targetPath: string,
  discover: DiscoverFn = discoverNextJsProject,
): Promise<DiscoveryOutcome> {
  try {
    return { discovery: await discover(targetPath) };
  } catch (error: unknown) {
    return {
      discovery: createEmptyDiscovery(targetPath),
      failure: `Project discovery failed: ${describeError(error)}`,
    };
  }
}
