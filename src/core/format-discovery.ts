import type { DiscoveredProject } from '../types/discovery.js';
import { sanitizeForTerminal } from './terminal-text.js';

function formatProjectHeader(discovery: DiscoveredProject): string {
  if (!discovery.isNextJs) {
    return 'Not a Next.js project';
  }
  return discovery.nextVersion !== undefined
    ? `Next.js (${sanitizeForTerminal(discovery.nextVersion)})`
    : 'Next.js (version unknown)';
}

function formatEnvSummary(discovery: DiscoveredProject): string {
  if (discovery.envFiles.length === 0) {
    return 'none';
  }
  const names = discovery.envFiles
    .map((envFile) => sanitizeForTerminal(envFile.filePath))
    .join(', ');
  return `${discovery.envFiles.length} (${names})`;
}

function formatIssues(discovery: DiscoveredProject): string[] {
  return discovery.issues.map(
    (issue) =>
      `    - ${sanitizeForTerminal(issue.path)} (${issue.operation}: ${sanitizeForTerminal(issue.code)})`,
  );
}

/** Formats a concise, secret-free summary of a discovered Next.js project for CLI output. */
export function formatDiscoverySummary(discovery: DiscoveredProject): string {
  const routerLabel = discovery.hasSrcDir
    ? `${discovery.routerType} (src/)`
    : discovery.routerType;
  const proxyLabel =
    discovery.proxyFile !== undefined ? sanitizeForTerminal(discovery.proxyFile) : 'none';

  const lines = [
    `Discovery: ${formatProjectHeader(discovery)}`,
    `  Router:           ${routerLabel}`,
    `  Page Routes:      ${discovery.pageRoutes.length}`,
    `  API Routes:       ${discovery.apiRoutes.length}`,
    `  Server Actions:   ${discovery.serverActionFiles.length} file(s)`,
    `  Proxy/Middleware: ${proxyLabel}`,
    `  Env Files:        ${formatEnvSummary(discovery)}`,
  ];

  if (discovery.issues.length > 0) {
    lines.push(`  Skipped Paths:    ${discovery.issues.length}`, ...formatIssues(discovery));
  }

  return lines.join('\n');
}

const MAX_LISTED_STACKS = 3;

/** One line naming the detected stacks, such as `Django 5.0, Docker`, for projects that are not Next.js. */
function formatDetectedStacks(discovery: DiscoveredProject): string {
  if (discovery.stacks.length === 0) {
    return 'No known web stack found';
  }
  const names = discovery.stacks.slice(0, MAX_LISTED_STACKS).map((stack) => {
    const version = stack.version === undefined ? '' : ` ${stack.version}`;
    return sanitizeForTerminal(`${stack.name}${version}`);
  });
  const extra = discovery.stacks.length - names.length;
  return extra > 0 ? `${names.join(', ')} +${String(extra)}` : names.join(', ');
}

/**
 * One short line for headers and live screens, for example
 * "Next.js 15.1.0 (app router), 12 pages, 8 API routes", or the detected stacks, for example "Django 5.0, Docker".
 */
export function formatDiscoveryOneLiner(discovery: DiscoveredProject): string {
  if (!discovery.isNextJs) {
    return formatDetectedStacks(discovery);
  }
  const version =
    discovery.nextVersion !== undefined ? ` ${sanitizeForTerminal(discovery.nextVersion)}` : '';
  const router = discovery.routerType !== 'none' ? ` (${discovery.routerType} router)` : '';
  const pages = discovery.pageRoutes.length;
  const apis = discovery.apiRoutes.length;
  return `Next.js${version}${router}, ${String(pages)} ${pages === 1 ? 'page' : 'pages'}, ${String(apis)} API ${apis === 1 ? 'route' : 'routes'}`;
}
