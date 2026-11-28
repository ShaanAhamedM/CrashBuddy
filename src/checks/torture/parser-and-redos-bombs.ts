import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { CAGE_STACK_TRACE_RE } from '../cage/route-targets.js';
import { elapsedMs, materializeRoutePath, probeHttp } from '../http-probe.js';
import { requireLoadTargetUrl } from '../load/local-guard.js';
import { isRouteIgnored } from '../route-filter.js';

const CHECK_ID = 'chaos/parser-and-redos-bombs';
const MAX_MUTABLE_TARGETS = 8;
const MAX_GET_QUERY_TARGETS = 5;
const TORTURE_TIMEOUT_MS = 4_000;
const REDOS_DURATION_THRESHOLD_MS = 1_500;
const CAGE_LAG_SPIKE_THRESHOLD_MS = 250;
const JSON_NESTING_DEPTH = 250;

const MUTABLE_METHODS = ['POST', 'PUT', 'PATCH'] as const;
const SEARCH_GET_KEYWORD_RE =
  /(?:search|filter|query|lookup|find|match|validate|check|notes|users|items|products)/i;

const NULL_UNICODE_STRING = 'crashtest\u0000null\u202Ertl\u{1F680}';
const REDOS_REPEAT_STRING = `${'a'.repeat(25_000)}!`;
const REDOS_EMAIL_STRING = `a@${'a.'.repeat(2_000)}!`;
const PROTO_CANARY_MARKER = 'crashtestPolluted';

interface MutableBombTarget {
  readonly method: string;
  readonly urlPath: string;
}

function collectMutableMethod(route: DiscoveredApiRoute): string | undefined {
  if (route.router === 'pages') {
    return 'POST';
  }
  return MUTABLE_METHODS.find((method) => route.methods.includes(method));
}

function selectMutableTargets(ctx: CheckContext): readonly MutableBombTarget[] {
  const targets: MutableBombTarget[] = [];
  const seen = new Set<string>();

  for (const route of ctx.discovery.apiRoutes) {
    if (targets.length >= MAX_MUTABLE_TARGETS) {
      break;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    const method = collectMutableMethod(route);
    if (method === undefined) {
      continue;
    }
    const urlPath = materializeRoutePath(route.urlPath);
    if (!seen.has(urlPath)) {
      seen.add(urlPath);
      targets.push({ method, urlPath });
    }
  }

  return targets;
}

function selectSearchGetTargets(ctx: CheckContext): readonly string[] {
  const targets: string[] = [];
  const seen = new Set<string>();

  for (const route of ctx.discovery.apiRoutes) {
    if (targets.length >= MAX_GET_QUERY_TARGETS) {
      break;
    }
    if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
      continue;
    }
    if (route.router !== 'pages' && !route.methods.includes('GET')) {
      continue;
    }
    const urlPath = materializeRoutePath(route.urlPath);
    if (!SEARCH_GET_KEYWORD_RE.test(urlPath)) {
      continue;
    }
    if (!seen.has(urlPath)) {
      seen.add(urlPath);
      targets.push(urlPath);
    }
  }

  return targets;
}

function buildNullUnicodeJsonBody(): string {
  return JSON.stringify({
    query: NULL_UNICODE_STRING,
    q: NULL_UNICODE_STRING,
    search: NULL_UNICODE_STRING,
    text: NULL_UNICODE_STRING,
    message: NULL_UNICODE_STRING,
    name: NULL_UNICODE_STRING,
    title: NULL_UNICODE_STRING,
    content: NULL_UNICODE_STRING,
    input: NULL_UNICODE_STRING,
  });
}

/**
 * Constructs a raw JSON string preserving literal `__proto__` and `constructor` keys
 * alongside a 250-level nested JSON object (since object literals in JS interpret `__proto__`).
 */
export function buildDeepProtoJsonBomb(depth: number = JSON_NESTING_DEPTH): string {
  const nestedOpen = '{"a":'.repeat(depth);
  const nestedClose = '}'.repeat(depth);
  return `{"__proto__":{"${PROTO_CANARY_MARKER}":true},"constructor":{"prototype":{"${PROTO_CANARY_MARKER}":true}},"query":${nestedOpen}1${nestedClose}}`;
}

function buildRedosJsonBodies(): readonly string[] {
  return [
    JSON.stringify({
      email: REDOS_EMAIL_STRING,
      query: REDOS_REPEAT_STRING,
      q: REDOS_REPEAT_STRING,
      search: REDOS_REPEAT_STRING,
      pattern: REDOS_REPEAT_STRING,
      input: REDOS_REPEAT_STRING,
      text: REDOS_REPEAT_STRING,
      message: REDOS_EMAIL_STRING,
    }),
    JSON.stringify({
      email: REDOS_EMAIL_STRING,
      query: REDOS_EMAIL_STRING,
      q: REDOS_EMAIL_STRING,
      search: REDOS_EMAIL_STRING,
      pattern: REDOS_EMAIL_STRING,
      input: REDOS_EMAIL_STRING,
      text: REDOS_EMAIL_STRING,
    }),
  ];
}

function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new Error('Parser and ReDoS bomb check aborted by caller signal.');
  }
}

function isTimeoutErrorMessage(message: string): boolean {
  return /timed out|aborted|abort/i.test(message);
}

/**
 * Fires null-byte/Unicode bombs, 250-level deep JSON & prototype-pollution bombs,
 * and ReDoS catastrophic-backtracking probes across API handlers.
 */
export const parserAndRedosBombsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Null-Byte, Deep-JSON, Proto Pollution & ReDoS Bombs',
  category: 'chaos',
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
    if (!req.ok) {
      return req.skippedResult;
    }

    const mutableTargets = selectMutableTargets(ctx);
    const getSearchTargets = selectSearchGetTargets(ctx);
    if (mutableTargets.length === 0 && getSearchTargets.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No mutable or query-accepting API routes discovered for parser/ReDoS torture testing.',
        evidence: 'Zero eligible POST/PUT/PATCH or search GET API routes found.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const findings: string[] = [];
    const affectedTargets = new Set<string>();
    const probeErrors: string[] = [];

    const nullBody = buildNullUnicodeJsonBody();
    const deepProtoBody = buildDeepProtoJsonBomb(JSON_NESTING_DEPTH);
    const redosBodies = buildRedosJsonBodies();
    const cleanFollowUpBody = JSON.stringify({ probe: 'crashtest-clean-followup' });

    const runBombRequest = async (params: {
      readonly label: string;
      readonly targetLabel: string;
      readonly method: string;
      readonly path: string;
      readonly body?: string;
      readonly measureLagAndDuration: boolean;
    }): Promise<void> => {
      checkAborted(ctx.signal);
      const beforeMetricsCount = ctx.cage?.getMetrics().length ?? 0;

      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: params.path,
          method: params.method,
          ...(params.body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: params.body }
            : {}),
          timeoutMs: TORTURE_TIMEOUT_MS,
        });

        const hasStackLeak = CAGE_STACK_TRACE_RE.test(res.bodyText);
        if (res.status >= 500 || hasStackLeak) {
          const markers: string[] = [];
          if (res.status >= 500) {
            markers.push(`HTTP ${res.status}`);
          }
          if (hasStackLeak) {
            markers.push('stack trace leak');
          }
          affectedTargets.add(params.targetLabel);
          findings.push(`${params.targetLabel} failed ${params.label} (${markers.join(' + ')})`);
          return;
        }

        if (params.measureLagAndDuration) {
          const newSamples =
            ctx.cage !== undefined ? ctx.cage.getMetrics().slice(beforeMetricsCount) : [];
          const lagSample = newSamples.find(
            (s) =>
              s.elp99Ms > CAGE_LAG_SPIKE_THRESHOLD_MS ||
              s.elMaxMs > CAGE_LAG_SPIKE_THRESHOLD_MS,
          );

          if (res.durationMs > REDOS_DURATION_THRESHOLD_MS || lagSample !== undefined) {
            affectedTargets.add(params.targetLabel);
            const lagDetail =
              lagSample !== undefined
                ? `cage event-loop lag p99=${lagSample.elp99Ms}ms, max=${lagSample.elMaxMs}ms`
                : `elapsed=${res.durationMs}ms`;
            findings.push(
              `${params.targetLabel} stalled on ${params.label} (${lagDetail}, HTTP ${res.status})`,
            );
          }
        }
      } catch (probeError: unknown) {
        checkAborted(ctx.signal);
        const detail = probeError instanceof Error ? probeError.message : String(probeError);
        if (params.measureLagAndDuration && isTimeoutErrorMessage(detail)) {
          affectedTargets.add(params.targetLabel);
          findings.push(
            `${params.targetLabel} hung/timed out on ${params.label} (${sanitizeForTerminal(detail)})`,
          );
          return;
        }
        probeErrors.push(
          `${params.targetLabel} (${params.label}): ${sanitizeForTerminal(detail)}`,
        );
      }
    };

    for (const target of mutableTargets) {
      const targetLabel = `${target.method} ${sanitizeForTerminal(target.urlPath)}`;

      // 1. Null-Byte & Unicode Bomb
      await runBombRequest({
        label: 'null-byte/Unicode bomb',
        targetLabel,
        method: target.method,
        path: target.urlPath,
        body: nullBody,
        measureLagAndDuration: false,
      });

      // 2. Deep 250-level JSON & Prototype Pollution Bomb + clean follow-up verification
      await runBombRequest({
        label: 'deep-JSON/prototype-pollution bomb',
        targetLabel,
        method: target.method,
        path: target.urlPath,
        body: deepProtoBody,
        measureLagAndDuration: false,
      });

      try {
        checkAborted(ctx.signal);
        const followUp = await probeHttp({
          baseUrl: req.localUrl,
          path: target.urlPath,
          method: target.method,
          headers: { 'content-type': 'application/json' },
          body: cleanFollowUpBody,
          timeoutMs: TORTURE_TIMEOUT_MS,
        });
        if (followUp.bodyText.includes(PROTO_CANARY_MARKER)) {
          affectedTargets.add(targetLabel);
          findings.push(
            `${targetLabel} reflected "${PROTO_CANARY_MARKER}" in clean follow-up response after __proto__/constructor payload (prototype pollution)`,
          );
        }
      } catch (followUpErr: unknown) {
        checkAborted(ctx.signal);
        const detail =
          followUpErr instanceof Error ? followUpErr.message : String(followUpErr);
        probeErrors.push(
          `${targetLabel} (proto follow-up): ${sanitizeForTerminal(detail)}`,
        );
      }

      // 3. ReDoS Catastrophic Backtracking Bombs
      for (let idx = 0; idx < redosBodies.length; idx += 1) {
        await runBombRequest({
          label: `ReDoS bomb #${idx + 1}`,
          targetLabel,
          method: target.method,
          path: target.urlPath,
          body: redosBodies[idx],
          measureLagAndDuration: true,
        });
      }
    }

    const encodedNullQuery = encodeURIComponent(NULL_UNICODE_STRING);
    const encodedRedosEmail = encodeURIComponent(REDOS_EMAIL_STRING);

    for (const getPath of getSearchTargets) {
      const safePath = sanitizeForTerminal(getPath);
      const targetLabel = `GET ${safePath}`;

      await runBombRequest({
        label: 'GET null-byte/Unicode query bomb',
        targetLabel,
        method: 'GET',
        path: `${getPath}?q=${encodedNullQuery}&search=${encodedNullQuery}&query=${encodedNullQuery}`,
        measureLagAndDuration: false,
      });

      await runBombRequest({
        label: 'GET ReDoS query bomb',
        targetLabel,
        method: 'GET',
        path: `${getPath}?q=${encodedRedosEmail}&email=${encodedRedosEmail}&search=${encodedRedosEmail}`,
        measureLagAndDuration: true,
      });
    }

    if (findings.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Parser, prototype-pollution, or ReDoS torture bombs triggered ${findings.length} failure(s) across ${affectedTargets.size} API route(s).`,
        evidence: [
          ...findings.slice(0, 20),
          ...(probeErrors.length > 0 ? [`Probe errors: ${probeErrors.slice(0, 5).join('; ')}`] : []),
        ].join('; '),
        affectedTarget: Array.from(affectedTargets).join(', '),
        fixHint:
          'Validate strings against null bytes (\u0000), enforce maximum JSON nesting depth, strip `__proto__`/`constructor`/`prototype` keys via schema validation (e.g., Zod), and eliminate nested-quantifier regexes.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (probeErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Parser/ReDoS torture probes encountered unexpected connection errors on ${probeErrors.length} probe(s).`,
        evidence: probeErrors.slice(0, 10).join('; '),
        fixHint: 'Ensure API endpoints reject malformed or extreme inputs quickly with HTTP 400/413.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${mutableTargets.length} mutable and ${getSearchTargets.length} search API route(s) survived null-byte, deep-JSON/proto, and ReDoS bombs safely.`,
      evidence: `Checked mutable=[${mutableTargets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}] searchGet=[${getSearchTargets.map(sanitizeForTerminal).join(', ')}].`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
