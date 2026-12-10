import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import type { CageMetricsSample } from '../../types/cage.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import type { DiscoveredApiRoute } from '../../types/discovery.js';
import { elapsedMs, materializeRoutePath, probeHttp } from '../http-probe.js';
import { requireLoadTargetUrl } from '../load/local-guard.js';
import { isRouteIgnored } from '../route-filter.js';
import { STACK_TRACE_MARKER_RE } from '../stack-trace.js';

const CHECK_ID = 'chaos/parser-and-redos-bombs';
const MAX_MUTABLE_TARGETS = 8;
const MAX_GET_QUERY_TARGETS = 5;
const TORTURE_TIMEOUT_MS = 4_000;
const REDOS_DURATION_THRESHOLD_MS = 1_500;
const REDOS_MIN_EXCESS_DURATION_MS = 1_000;
const CAGE_LAG_SPIKE_THRESHOLD_MS = 250;
const COLD_START_RECHECK_THRESHOLD_MS = 400;
const JSON_NESTING_DEPTH = 250;
const MAX_JSON_NESTING_DEPTH = 10_000;

const MUTABLE_METHODS = ['POST', 'PUT', 'PATCH'] as const;
const SEARCH_GET_KEYWORD_RE =
  /(?:search|filter|query|lookup|find|match|validate|check|notes|users|items|products)/i;

const NULL_UNICODE_STRING = 'crashbuddy\u0000null\u202Ertl\u{1F680}';
const REDOS_REPEAT_STRING = `${'a'.repeat(25_000)}!`;
const REDOS_EMAIL_STRING = `a@${'a.'.repeat(2_000)}!`;
const PROTO_CANARY_MARKER = 'crashbuddyPolluted';

interface MutableBombTarget {
  readonly method: string;
  readonly urlPath: string;
}

export interface RedosLatencyAssessment {
  readonly stalled: boolean;
  readonly detail?: string;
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
 * alongside a nested JSON object without ever mutating CrashBuddy's own `Object.prototype`.
 */
export function buildDeepProtoJsonBomb(depth: number = JSON_NESTING_DEPTH): string {
  if (!Number.isSafeInteger(depth) || depth < 1 || depth > MAX_JSON_NESTING_DEPTH) {
    throw new RangeError(
      `depth must be an integer between 1 and ${MAX_JSON_NESTING_DEPTH}, received ${String(depth)}.`,
    );
  }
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

const PARSER_BOMB_ABORT_MESSAGE = 'Parser and ReDoS bomb check aborted by caller signal.';

function isTimeoutErrorMessage(message: string): boolean {
  return /timed out|timeout/i.test(message);
}

function hasOwnPropertyRecursive(
  value: unknown,
  key: string,
  visited: Set<unknown> = new Set(),
): boolean {
  if (typeof value !== 'object' || value === null || visited.has(value)) {
    return false;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    return value.some((item) => hasOwnPropertyRecursive(item, key, visited));
  }

  if (Object.prototype.hasOwnProperty.call(value, key)) {
    return true;
  }

  return Object.values(value).some((entry) => hasOwnPropertyRecursive(entry, key, visited));
}

function responseShowsPrototypePollution(bodyText: string): boolean {
  const trimmed = bodyText.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      // JSON.parse defines properties via CreateDataProperty and never mutates Object.prototype.
      const parsed: unknown = JSON.parse(trimmed);
      return hasOwnPropertyRecursive(parsed, PROTO_CANARY_MARKER);
    } catch (jsonErr: unknown) {
      if (!(jsonErr instanceof SyntaxError)) {
        throw jsonErr;
      }
    }
  }
  return bodyText.includes(PROTO_CANARY_MARKER);
}

/**
 * Evaluates whether a ReDoS probe genuinely stalled relative to the route's warm benign baseline,
 * preventing false positives on cold-start compilation, legitimately slow DB endpoints, or
 * unrelated background event-loop lag spikes during fast responses.
 */
export function evaluateRedosStall(params: {
  readonly responseDurationMs: number;
  readonly baselineDurationMs: number;
  readonly cageSamplesDuringProbe: readonly CageMetricsSample[];
}): RedosLatencyAssessment {
  const baselineMs = Math.max(0, params.baselineDurationMs);
  const excessDurationMs = Math.max(0, params.responseDurationMs - baselineMs);

  // Correlate Cage event-loop spikes with the probe itself: a synchronous ReDoS block on the
  // event loop must delay the HTTP response by at least the lag threshold above baseline.
  if (excessDurationMs >= CAGE_LAG_SPIKE_THRESHOLD_MS) {
    const lagSample = params.cageSamplesDuringProbe.find(
      (s) =>
        s.elp99Ms > CAGE_LAG_SPIKE_THRESHOLD_MS ||
        s.elMaxMs > CAGE_LAG_SPIKE_THRESHOLD_MS,
    );
    if (lagSample !== undefined) {
      return {
        stalled: true,
        detail: `cage event-loop lag p99=${lagSample.elp99Ms}ms, max=${lagSample.elMaxMs}ms, elapsed=${params.responseDurationMs}ms vs baseline=${baselineMs}ms`,
      };
    }
  }

  if (
    params.responseDurationMs >= REDOS_DURATION_THRESHOLD_MS &&
    excessDurationMs >= REDOS_MIN_EXCESS_DURATION_MS &&
    params.responseDurationMs >= baselineMs * 2
  ) {
    return {
      stalled: true,
      detail: `elapsed=${params.responseDurationMs}ms vs baseline=${baselineMs}ms`,
    };
  }

  return { stalled: false };
}

/**
 * Fires null-byte/Unicode bombs, 250-level deep JSON & prototype-pollution bombs,
 * and baseline-calibrated ReDoS catastrophic-backtracking probes across API handlers.
 */
export const parserAndRedosBombsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Null-Byte, Deep-JSON, Proto Pollution & ReDoS Bombs',
  category: 'chaos',
  requiresServer: true,
  needsApiRoutes: true,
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
    const brokenBaselines: string[] = [];
    let serverFrozen = false;

    // Sends one clean, valid request. Used before the bombs (a route that already fails on clean input must
    // not be blamed on the bombs) and after the ReDoS bombs (to notice a frozen server).
    const readCleanProbe = async (params: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }): Promise<{ readonly ok: true; readonly status: number } | { readonly ok: false; readonly detail: string }> => {
      throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: params.path,
          method: params.method,
          ...(params.body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: params.body }
            : {}),
          timeoutMs: TORTURE_TIMEOUT_MS,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        return { ok: true, status: res.status };
      } catch (error: unknown) {
        throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
        const detail = error instanceof Error ? error.message : String(error);
        return { ok: false, detail: sanitizeForTerminal(detail) };
      }
    };

    const nullBody = buildNullUnicodeJsonBody();
    const deepProtoBody = buildDeepProtoJsonBomb(JSON_NESTING_DEPTH);
    const redosBodies = buildRedosJsonBodies();
    const cleanFollowUpBody = JSON.stringify({
      probe: 'crashbuddy-clean-followup',
      query: 'crashbuddy',
      email: 'user@example.com',
    });

    const measureWarmBaselineMs = async (params: {
      readonly method: string;
      readonly path: string;
      readonly body?: string;
    }): Promise<{ readonly durationMs: number; readonly timedOut: boolean; readonly bodyText?: string }> => {
      throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
      const first = await probeHttp({
        baseUrl: req.localUrl,
        path: params.path,
        method: params.method,
        ...(params.body !== undefined
          ? { headers: { 'content-type': 'application/json' }, body: params.body }
          : {}),
        timeoutMs: TORTURE_TIMEOUT_MS,
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
      });

      // If the first benign probe looks like a cold start (>400ms), take a second warm reading
      // and use the lower value so cold-start latency neither false-positives nor hides ReDoS.
      if (first.durationMs > COLD_START_RECHECK_THRESHOLD_MS) {
        throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
        const second = await probeHttp({
          baseUrl: req.localUrl,
          path: params.path,
          method: params.method,
          ...(params.body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: params.body }
            : {}),
          timeoutMs: TORTURE_TIMEOUT_MS,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        return {
          durationMs: Math.min(first.durationMs, second.durationMs),
          timedOut: false,
          bodyText: first.bodyText,
        };
      }

      return { durationMs: first.durationMs, timedOut: false, bodyText: first.bodyText };
    };

    const runBombRequest = async (params: {
      readonly label: string;
      readonly targetLabel: string;
      readonly method: string;
      readonly path: string;
      readonly body?: string;
      readonly measureLagAndDuration: boolean;
      readonly baselineDurationMs?: number;
      readonly baselineTimedOut?: boolean;
    }): Promise<void> => {
      throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
      const probeStartTs = Date.now();
      // Ensure prior telemetry lines are ingested before the probe window starts.
      ctx.cage?.getMetrics();

      try {
        const res = await probeHttp({
          baseUrl: req.localUrl,
          path: params.path,
          method: params.method,
          ...(params.body !== undefined
            ? { headers: { 'content-type': 'application/json' }, body: params.body }
            : {}),
          timeoutMs: TORTURE_TIMEOUT_MS,
          ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        });

        const hasStackLeak = STACK_TRACE_MARKER_RE.test(res.bodyText);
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
            ctx.cage !== undefined
              ? ctx.cage.getMetrics().filter((sample) => sample.ts >= probeStartTs)
              : [];
          const stall = evaluateRedosStall({
            responseDurationMs: res.durationMs,
            baselineDurationMs: params.baselineDurationMs ?? 0,
            cageSamplesDuringProbe: newSamples,
          });

          if (stall.stalled) {
            affectedTargets.add(params.targetLabel);
            findings.push(
              `${params.targetLabel} stalled on ${params.label} (${stall.detail ?? `elapsed=${res.durationMs}ms`}, HTTP ${res.status})`,
            );
          }
        }
      } catch (probeError: unknown) {
        throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
        const detail = probeError instanceof Error ? probeError.message : String(probeError);
        if (
          params.measureLagAndDuration &&
          params.baselineTimedOut !== true &&
          isTimeoutErrorMessage(detail)
        ) {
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

      // 0. Clean baseline: a route that already answers 5xx to valid input cannot be judged by bombs.
      const cleanBefore = await readCleanProbe({
        method: target.method,
        path: target.urlPath,
        body: cleanFollowUpBody,
      });
      if (cleanBefore.ok && cleanBefore.status >= 500) {
        brokenBaselines.push(`${targetLabel} (HTTP ${cleanBefore.status} on a clean request)`);
        continue;
      }

      // 1. Null-Byte & Unicode Bomb
      await runBombRequest({
        label: 'null-byte/Unicode bomb',
        targetLabel,
        method: target.method,
        path: target.urlPath,
        body: nullBody,
        measureLagAndDuration: false,
      });

      // 2. Deep 250-level JSON & Prototype Pollution Bomb + warm clean follow-up verification
      await runBombRequest({
        label: 'deep-JSON/prototype-pollution bomb',
        targetLabel,
        method: target.method,
        path: target.urlPath,
        body: deepProtoBody,
        measureLagAndDuration: false,
      });

      let baselineDurationMs = 0;
      let baselineTimedOut = false;
      try {
        const baseline = await measureWarmBaselineMs({
          method: target.method,
          path: target.urlPath,
          body: cleanFollowUpBody,
        });
        baselineDurationMs = baseline.durationMs;
        if (baseline.bodyText !== undefined && responseShowsPrototypePollution(baseline.bodyText)) {
          affectedTargets.add(targetLabel);
          findings.push(
            `${targetLabel} reflected "${PROTO_CANARY_MARKER}" in clean follow-up response after __proto__/constructor payload (prototype pollution)`,
          );
        }
      } catch (followUpErr: unknown) {
        throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
        const detail =
          followUpErr instanceof Error ? followUpErr.message : String(followUpErr);
        if (isTimeoutErrorMessage(detail)) {
          baselineTimedOut = true;
        }
        probeErrors.push(
          `${targetLabel} (proto follow-up): ${sanitizeForTerminal(detail)}`,
        );
      }

      // 3. ReDoS Catastrophic Backtracking Bombs (calibrated against warm baseline)
      for (const [idx, redosBody] of redosBodies.entries()) {
        await runBombRequest({
          label: `ReDoS bomb #${idx + 1}`,
          targetLabel,
          method: target.method,
          path: target.urlPath,
          body: redosBody,
          measureLagAndDuration: true,
          baselineDurationMs,
          baselineTimedOut,
        });
      }

      // ReDoS bombs run last for each route; make sure the server is still alive before moving on.
      const cleanAfter = await readCleanProbe({
        method: target.method,
        path: target.urlPath,
        body: cleanFollowUpBody,
      });
      if (!cleanAfter.ok) {
        affectedTargets.add(targetLabel);
        findings.push(
          `${targetLabel} left the server unresponsive after the ReDoS bombs (${cleanAfter.detail}); the remaining routes were not probed`,
        );
        serverFrozen = true;
        break;
      }
    }

    const encodedNullQuery = encodeURIComponent(NULL_UNICODE_STRING);
    const encodedRedosEmail = encodeURIComponent(REDOS_EMAIL_STRING);

    for (const getPath of serverFrozen ? [] : getSearchTargets) {
      const safePath = sanitizeForTerminal(getPath);
      const targetLabel = `GET ${safePath}`;

      const cleanGetBefore = await readCleanProbe({
        method: 'GET',
        path: `${getPath}?q=crashbuddy&email=user%40example.com&search=crashbuddy`,
      });
      if (cleanGetBefore.ok && cleanGetBefore.status >= 500) {
        brokenBaselines.push(`${targetLabel} (HTTP ${cleanGetBefore.status} on a clean request)`);
        continue;
      }

      await runBombRequest({
        label: 'GET null-byte/Unicode query bomb',
        targetLabel,
        method: 'GET',
        path: `${getPath}?q=${encodedNullQuery}&search=${encodedNullQuery}&query=${encodedNullQuery}`,
        measureLagAndDuration: false,
      });

      let baselineDurationMs = 0;
      let baselineTimedOut = false;
      try {
        const baseline = await measureWarmBaselineMs({
          method: 'GET',
          path: `${getPath}?q=crashbuddy&email=user%40example.com&search=crashbuddy`,
        });
        baselineDurationMs = baseline.durationMs;
      } catch (baselineErr: unknown) {
        throwIfAborted(ctx.signal, PARSER_BOMB_ABORT_MESSAGE);
        const detail = baselineErr instanceof Error ? baselineErr.message : String(baselineErr);
        if (isTimeoutErrorMessage(detail)) {
          baselineTimedOut = true;
        }
        probeErrors.push(`${targetLabel} (baseline): ${sanitizeForTerminal(detail)}`);
      }

      await runBombRequest({
        label: 'GET ReDoS query bomb',
        targetLabel,
        method: 'GET',
        path: `${getPath}?q=${encodedRedosEmail}&email=${encodedRedosEmail}&search=${encodedRedosEmail}`,
        measureLagAndDuration: true,
        baselineDurationMs,
        baselineTimedOut,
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
          ...(brokenBaselines.length > 0
            ? [`Not judged (already failing on a clean request): ${brokenBaselines.join(', ')}`]
            : []),
        ].join('; '),
        affectedTarget: Array.from(affectedTargets).join(', '),
        fixHint:
          'Validate strings against null bytes (\\u0000), enforce maximum JSON nesting depth, strip `__proto__`/`constructor`/`prototype` keys via schema validation (e.g., Zod), and eliminate nested-quantifier regexes.',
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

    const totalTargets = mutableTargets.length + getSearchTargets.length;
    const brokenNote =
      brokenBaselines.length > 0
        ? ` Not judged (already failing on a clean request, so the bombs could not be blamed): ${brokenBaselines.join(', ')}.`
        : '';

    if (brokenBaselines.length === totalTargets) {
      return {
        id: CHECK_ID,
        passed: true,
        skipped: true,
        severity: 'info',
        summary: 'No API route could be judged: every route already answers HTTP 5xx to a clean request.',
        evidence: brokenNote.trim(),
        durationMs: elapsedMs(startedAt),
      };
    }

    const judgedMutable = mutableTargets.length - brokenBaselines.filter((label) => !label.startsWith('GET ')).length;
    const judgedSearch = getSearchTargets.length - brokenBaselines.filter((label) => label.startsWith('GET ')).length;
    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${judgedMutable} mutable and ${judgedSearch} search API route(s) survived null-byte, deep-JSON/proto, and ReDoS bombs safely.`,
      evidence: `Checked mutable=[${mutableTargets.map((t) => `${t.method} ${sanitizeForTerminal(t.urlPath)}`).join(', ')}] searchGet=[${getSearchTargets.map(sanitizeForTerminal).join(', ')}].${brokenNote}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
