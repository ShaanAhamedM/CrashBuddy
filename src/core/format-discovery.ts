import type { DiscoveredProject } from '../types/discovery.js';

function formatProjectHeader(discovery: DiscoveredProject): string {
  if (!discovery.isNextJs) {
    return 'Not a Next.js project';
  }
  return discovery.nextVersion !== undefined
    ? `Next.js (${discovery.nextVersion})`
    : 'Next.js (version unknown)';
}

function formatEnvSummary(discovery: DiscoveredProject): string {
  if (discovery.envFiles.length === 0) {
    return 'none';
  }
  const names = discovery.envFiles.map((envFile) => envFile.filePath).join(', ');
  return `${discovery.envFiles.length} (${names})`;
}

/** Formats a concise, secret-free summary of a discovered Next.js project for CLI output. */
export function formatDiscoverySummary(discovery: DiscoveredProject): string {
  const routerLabel = discovery.hasSrcDir
    ? `${discovery.routerType} (src/)`
    : discovery.routerType;

  const lines = [
    `Discovery: ${formatProjectHeader(discovery)}`,
    `  Router:           ${routerLabel}`,
    `  Page Routes:      ${discovery.pageRoutes.length}`,
    `  API Routes:       ${discovery.apiRoutes.length}`,
    `  Server Actions:   ${discovery.serverActionFiles.length} file(s)`,
    `  Proxy/Middleware: ${discovery.proxyFile ?? 'none'}`,
    `  Env Files:        ${formatEnvSummary(discovery)}`,
  ];

  return lines.join('\n');
}
