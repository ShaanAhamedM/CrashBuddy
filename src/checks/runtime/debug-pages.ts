import { randomBytes } from 'node:crypto';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs, probeHttp, requireLocalUrl } from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { STRONG_STACK_TRACE_MARKER_RE } from '../stack-trace.js';

const CHECK_ID = 'config/debug-pages';
const MAX_LISTED_FINDINGS = 10;
const LONG_SEGMENT_LENGTH = 2000;

const SEVERITY_RANK: Readonly<Record<CheckSeverity, number>> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
  info: 0,
};

interface DebugFinding {
  readonly path: string;
  readonly status: number;
  readonly markerName: string;
  readonly severity: CheckSeverity;
}

interface BodyMarkerRule {
  readonly markerName: string;
  readonly severity: CheckSeverity;
  readonly matches: (body: string) => boolean;
}

interface DebugEndpointSpec {
  readonly path: string;
  readonly markerName: string;
  readonly severity: CheckSeverity;
  readonly matches: (body: string) => boolean;
}

const BODY_MARKER_RULES: readonly BodyMarkerRule[] = [
  {
    markerName: 'Django DEBUG=True error page',
    severity: 'high',
    matches: (body) =>
      /You(?:'|&#x27;|&#39;)re seeing this error because you have\s*<code>DEBUG\s*=\s*True<\/code>/i.test(
        body,
      ),
  },
  {
    markerName: 'Laravel Whoops/Ignition debug page',
    severity: 'high',
    matches: (body) =>
      /\bWhoops!|\bWhoops\\Run\b|Spatie\\Ignition|Facade\\Ignition|Laravel\s+Ignition|<title>[^<]*Ignition/i.test(
        body,
      ),
  },
  {
    markerName: 'Flask/Werkzeug debugger',
    severity: 'high',
    matches: (body) =>
      /Werkzeug Debugger|The debugger caught an exception|Interactive console/i.test(body),
  },
  {
    markerName: 'Rails debug error page',
    severity: 'high',
    matches: (body) => /Action Controller:\s*Exception caught|\bRouting Error\b/.test(body),
  },
  {
    markerName: 'Spring Whitelabel error trace',
    severity: 'high',
    matches: (body) =>
      body.includes('Whitelabel Error Page') &&
      (/\btrace\b/i.test(body) ||
        STRONG_STACK_TRACE_MARKER_RE.test(body) ||
        /\bat\s+org\.springframework\./.test(body) ||
        /\bjava\.lang\.\w+Exception\b/.test(body)),
  },
  {
    markerName: 'ASP.NET Server Error page',
    severity: 'high',
    matches: (body) => /Server Error in '[^']*' Application/i.test(body),
  },
  {
    markerName: 'PHP verbose error/stack trace',
    severity: 'high',
    matches: (body) =>
      /(?:Fatal error:|Stack trace:|Warning:\s)[^\r\n]*(?:\/[^\s:]+\.php|[A-Za-z]:\\[^\s:]+\.php|on line \d+)/i.test(
        body,
      ),
  },
  {
    markerName: 'Node.js stack trace',
    severity: 'high',
    matches: (body) =>
      body.includes('at Object.<anonymous>') || STRONG_STACK_TRACE_MARKER_RE.test(body),
  },
];

function hasActuatorLinks(body: string): boolean {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith('{')) {
    return false;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return '_links' in parsed;
    }
    return false;
  } catch (error: unknown) {
    void error;
    return /"_links"\s*:/.test(body);
  }
}

const DEBUG_ENDPOINT_SPECS: readonly DebugEndpointSpec[] = [
  {
    path: '/console',
    markerName: 'Werkzeug interactive console',
    severity: 'high',
    matches: (body) => /Werkzeug|Interactive Console|EVALEX/i.test(body),
  },
  {
    path: '/_debugbar',
    markerName: 'Laravel Debugbar',
    severity: 'high',
    matches: (body) => /phpdebugbar|Laravel Debugbar|_debugbar/i.test(body),
  },
  {
    path: '/_ignition/health-check',
    markerName: 'Laravel Ignition health-check',
    severity: 'high',
    matches: (body) => /can_execute_commands|ignition/i.test(body),
  },
  {
    path: '/telescope',
    markerName: 'Laravel Telescope dashboard',
    severity: 'high',
    matches: (body) => /Laravel Telescope|telescope-app|window\.Telescope/i.test(body),
  },
  {
    path: '/horizon',
    markerName: 'Laravel Horizon dashboard',
    severity: 'high',
    matches: (body) => /Laravel Horizon|horizon-app|window\.Horizon/i.test(body),
  },
  {
    path: '/__debug__/',
    markerName: 'Django Debug Toolbar',
    severity: 'high',
    matches: (body) => /djDebug|Django Debug Toolbar|djdt/i.test(body),
  },
  {
    path: '/debug',
    markerName: 'Exposed debug endpoint',
    severity: 'high',
    matches: (body) =>
      /pprof|debug\/pprof|Werkzeug|Debug Toolbar|__debug__|stack trace|goroutine/i.test(body),
  },
  {
    path: '/actuator',
    markerName: 'Spring Actuator _links index',
    severity: 'high',
    matches: hasActuatorLinks,
  },
  {
    path: '/swagger-ui.html',
    markerName: 'Swagger UI API surface',
    severity: 'medium',
    matches: (body) => /swagger-ui|SwaggerUIBundle|Swagger UI/i.test(body),
  },
  {
    path: '/v2/api-docs',
    markerName: 'Swagger/OpenAPI v2 spec',
    severity: 'medium',
    matches: (body) => /"(?:swagger|openapi|paths)"\s*:/i.test(body),
  },
  {
    path: '/elmah.axd',
    markerName: 'ELMAH error log',
    severity: 'high',
    matches: (body) => /Error Log for|ELMAH/i.test(body),
  },
  {
    path: '/trace.axd',
    markerName: 'ASP.NET trace.axd',
    severity: 'high',
    matches: (body) => /Application Trace|Request Details|Trace\.axd/i.test(body),
  },
];

function formatDisplayPath(rawPath: string): string {
  const safe = sanitizeForTerminal(rawPath);
  if (safe.length <= 80) {
    return safe;
  }
  return `${safe.slice(0, 32)}...(${String(safe.length)} chars)`;
}

function capList(items: readonly string[]): string {
  if (items.length <= MAX_LISTED_FINDINGS) {
    return items.join('; ');
  }
  const shown = items.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join('; ')}; +${String(items.length - MAX_LISTED_FINDINGS)} more`;
}

function capUniquePaths(paths: readonly string[]): string {
  const unique = Array.from(new Set(paths));
  if (unique.length <= MAX_LISTED_FINDINGS) {
    return unique.join(', ');
  }
  const shown = unique.slice(0, MAX_LISTED_FINDINGS);
  return `${shown.join(', ')}, +${String(unique.length - MAX_LISTED_FINDINGS)} more`;
}

function highestSeverity(findings: readonly DebugFinding[]): CheckSeverity {
  let highest: CheckSeverity = 'info';
  for (const finding of findings) {
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[highest]) {
      highest = finding.severity;
    }
  }
  return highest;
}

const OWN_SERVER_STACK_IDS: ReadonlySet<string> = new Set([
  'express',
  'fastify',
  'koa',
  'hono',
  'nestjs',
  'nuxt',
  'remix',
  'sveltekit',
]);

/**
 * True when an error page comes from Vite's own preview server rather than from the app. A Vite
 * front-end is deployed as static files on a host, so that server's error page is not something
 * a visitor would ever see. Only applies to a Vite project that has no server of its own.
 */
export function isToolServerTrace(bodyText: string, stackIds: readonly string[]): boolean {
  if (!stackIds.includes('vite') || stackIds.some((id) => OWN_SERVER_STACK_IDS.has(id))) {
    return false;
  }
  const text = bodyText.replaceAll('\\', '/');
  return text.includes('viteHtmlFallbackMiddleware') || text.includes('node_modules/vite/dist/');
}

/** Probes error triggers and common framework debug endpoints for verbose debug pages or stack traces. */
export const debugPagesCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Exposed Debug Pages & Verbose Error Traces',
  category: 'config',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLocalUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const triggerPaths: readonly string[] = [
      `/crashbuddy-404-${randomBytes(6).toString('hex')}`,
      '/%',
      '/%zz',
      `/${'a'.repeat(LONG_SEGMENT_LENGTH)}`,
    ].filter((path) => !isRouteIgnored(path, ctx.ignoredRoutes));

    const endpointSpecs = DEBUG_ENDPOINT_SPECS.filter(
      (spec) => !isRouteIgnored(spec.path, ctx.ignoredRoutes),
    );

    const totalTargets = triggerPaths.length + endpointSpecs.length;
    if (totalTargets === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No paths selected to probe for debug pages.',
        evidence: 'All candidate debug paths were excluded by --ignore-routes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const findings: DebugFinding[] = [];
    const seenKeys = new Set<string>();
    const probeErrors: string[] = [];

    const recordFinding = (finding: DebugFinding): void => {
      const key = `${finding.path}|${finding.markerName}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        findings.push(finding);
      }
    };

    const stackIds = ctx.discovery.stacks.map((stack) => stack.id);
    const inspectBodyMarkers = (displayPath: string, status: number, bodyText: string): void => {
      if (isToolServerTrace(bodyText, stackIds)) {
        return;
      }
      for (const rule of BODY_MARKER_RULES) {
        if (rule.matches(bodyText)) {
          recordFinding({
            path: displayPath,
            status,
            markerName: sanitizeForTerminal(rule.markerName),
            severity: rule.severity,
          });
        }
      }
    };

    for (const path of triggerPaths) {
      throwIfAborted(ctx.signal, 'Debug pages check aborted.');
      const displayPath = formatDisplayPath(path);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path,
          method: 'GET',
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Debug pages check aborted.');
        inspectBodyMarkers(displayPath, res.status, res.bodyText);
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${displayPath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    for (const spec of endpointSpecs) {
      throwIfAborted(ctx.signal, 'Debug pages check aborted.');
      const displayPath = formatDisplayPath(spec.path);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: spec.path,
          method: 'GET',
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        throwIfAborted(ctx.signal, 'Debug pages check aborted.');

        inspectBodyMarkers(displayPath, res.status, res.bodyText);
        if (res.status === 200 && spec.matches(res.bodyText)) {
          recordFinding({
            path: displayPath,
            status: res.status,
            markerName: sanitizeForTerminal(spec.markerName),
            severity: spec.severity,
          });
        }
      } catch (error: unknown) {
        if (isSignalAborted(ctx.signal)) {
          throw error;
        }
        const detail = error instanceof Error ? error.message : String(error);
        probeErrors.push(`${displayPath}: ${sanitizeForTerminal(detail)}`);
      }
    }

    if (findings.length > 0) {
      const evidenceItems = findings.map(
        (f) => `${f.path} (HTTP ${String(f.status)}, ${f.markerName})`,
      );
      return {
        id: CHECK_ID,
        passed: false,
        severity: highestSeverity(findings),
        summary: `Detected ${String(findings.length)} exposed debug page(s) or verbose error trace(s).`,
        evidence: capList(evidenceItems),
        affectedTarget: capUniquePaths(findings.map((f) => f.path)),
        fixHint:
          'Disable debug mode and interactive consoles in production, return generic error pages without stack traces, and restrict or disable developer/API diagnostic endpoints (for example Django DEBUG=False, Laravel APP_DEBUG=false, Express NODE_ENV=production, or Spring Actuator/Swagger access controls).',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to probe ${String(probeErrors.length)} of ${String(totalTargets)} debug target(s).`,
        evidence: capList(probeErrors),
        fixHint: 'Verify the target server is reachable on the configured URL.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `No exposed debug pages or verbose stack traces detected across ${String(totalTargets)} probes.`,
      evidence: `Probed ${String(triggerPaths.length)} error-trigger path(s) and ${String(endpointSpecs.length)} debug endpoint(s) without framework debug markers.`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
