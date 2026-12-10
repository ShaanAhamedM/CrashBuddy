import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isSignalAborted, throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { isIdent, isPunct, tokenize, type Token } from '../../discovery/js-tokenizer.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import {
  elapsedMs,
  materializeRoutePath,
  probeHttp,
  type HttpProbeResponse,
} from '../http-probe.js';
import { isRouteIgnored } from '../route-filter.js';
import { requireLoadTargetUrl } from './local-guard.js';

const CHECK_ID = 'concurrency/double-spend-race';
const DEFAULT_CONCURRENCY = 10;
const GENERIC_PROBE_AMOUNT = 25;
export const DOUBLE_SPEND_PROBE_CODE = 'CRASHBUDDY-DS-COUPON-1';
const DOUBLE_SPEND_PROBE_USER = 'crashbuddy-user-1';

const TRANSACTIONAL_SEGMENT_RE =
  /(?:^|[-_])(?:redeem|checkout|claim|coupon|transfer|withdraw|purchase|spend|credit)(?:$|[-_])/i;

const STATE_COUNTER_KEY_RE =
  /balance|remaining|credit|credits|points|available|stock|inventory/i;

const SINGLE_USE_CONFLICT_RE =
  /already\s+(?:used|redeemed|claimed|applied|spent|processed)|single[- ]use|one[- ]time|duplicate\s+(?:redemption|claim|coupon|code)/i;

const EXHAUSTED_STATUSES = new Set([400, 409, 422]);

export interface DoubleSpendRaceOptions {
  readonly concurrency?: number;
}

interface StateFieldReading {
  readonly key: string;
  readonly value: number;
}

interface RaceAssessment {
  readonly isRace: boolean;
  readonly reasons: readonly string[];
}

export function isTransactionalRoute(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => TRANSACTIONAL_SEGMENT_RE.test(segment.toLowerCase()));
}

function collectReferencedBodyKeys(tokens: readonly Token[]): ReadonlySet<string> {
  const keys = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    // Pattern 1: `body.field` / `payload.field` / `data.field`
    if (
      (isIdent(tokens[i], 'body') || isIdent(tokens[i], 'payload') || isIdent(tokens[i], 'data')) &&
      isPunct(tokens[i + 1], '.') &&
      tokens[i + 2]?.kind === 'identifier'
    ) {
      const prop = tokens[i + 2]?.value;
      if (prop !== undefined) {
        keys.add(prop);
      }
      continue;
    }

    // Pattern 2: `const { amount, code } = await request.json()` or `const { amount } = body`
    if (
      (isIdent(tokens[i], 'const') || isIdent(tokens[i], 'let')) &&
      isPunct(tokens[i + 1], '{')
    ) {
      const extractedNames: string[] = [];
      let closeIdx = -1;
      for (let k = i + 2; k < tokens.length; k += 1) {
        if (isPunct(tokens[k], '}')) {
          closeIdx = k;
          break;
        }
        if (tokens[k]?.kind === 'identifier' && (isPunct(tokens[k - 1], '{') || isPunct(tokens[k - 1], ','))) {
          const val = tokens[k]?.value;
          if (val !== undefined) {
            extractedNames.push(val);
          }
        }
      }
      if (closeIdx > 0 && isPunct(tokens[closeIdx + 1], '=')) {
        const rhsSlice = tokens.slice(closeIdx + 2, Math.min(tokens.length, closeIdx + 9));
        const readsRequestBody = rhsSlice.some(
          (tok) => isIdent(tok, 'json') || isIdent(tok, 'body'),
        );
        if (readsRequestBody) {
          for (const name of extractedNames) {
            keys.add(name);
          }
        }
      }
    }
  }

  return keys;
}

export interface TransactionalPayloadOptions {
  readonly probeUser?: string;
  readonly probeCode?: string;
}

export async function buildTransactionalPayload(
  rootDir: string,
  filePath: string,
  options?: TransactionalPayloadOptions,
): Promise<{ readonly body: string; readonly readWarning?: string }> {
  const probeCode = options?.probeCode ?? DOUBLE_SPEND_PROBE_CODE;
  const probeUser = options?.probeUser ?? DOUBLE_SPEND_PROBE_USER;
  const payload: Record<string, unknown> = {
    amount: GENERIC_PROBE_AMOUNT,
    quantity: 1,
    points: GENERIC_PROBE_AMOUNT,
    coupon: probeCode,
    couponCode: probeCode,
    code: probeCode,
    userId: probeUser,
  };

  let readWarning: string | undefined;
  try {
    const source = await readFile(join(rootDir, filePath), 'utf8');
    const tokens = tokenize(source);
    for (const key of collectReferencedBodyKeys(tokens)) {
      if (key in payload) {
        continue;
      }
      if (/^(?:price|total|value|credits|cost|qty|count)$/i.test(key)) {
        payload[key] = GENERIC_PROBE_AMOUNT;
      } else if (/^(?:voucher|promo|promocode|accountid|itemid|token)$/i.test(key)) {
        payload[key] = probeCode;
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      const detail = error instanceof Error ? error.message : String(error);
      readWarning = `Could not inspect ${sanitizeForTerminal(filePath)} for payload fields: ${sanitizeForTerminal(detail)}`;
    }
  }

  return {
    body: JSON.stringify(payload),
    ...(readWarning !== undefined ? { readWarning } : {}),
  };
}

function collectStateCounters(
  value: unknown,
  found: StateFieldReading[],
  visited: Set<unknown> = new Set(),
): void {
  if (typeof value !== 'object' || value === null || visited.has(value)) {
    return;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectStateCounters(item, found, visited);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry)) {
      if (STATE_COUNTER_KEY_RE.test(key)) {
        found.push({ key, value: entry });
      }
    } else if (typeof entry === 'object' && entry !== null) {
      collectStateCounters(entry, found, visited);
    }
  }
}

function parseStateCountersFromResponse(res: HttpProbeResponse): readonly StateFieldReading[] {
  const trimmed = res.bodyText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const readings: StateFieldReading[] = [];
    collectStateCounters(parsed, readings);
    return readings;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return [];
    }
    throw error;
  }
}

/**
 * Evaluates burst + sequential follow-up responses to distinguish true double-spend /
 * single-use / lost-update races from safe atomic multi-unit stores and idempotent handlers.
 */
export function assessRaceResponses(options: {
  readonly burstResponses: readonly HttpProbeResponse[];
  readonly followUp: HttpProbeResponse;
}): RaceAssessment {
  const succeeded = options.burstResponses.filter(
    (res) => res.status >= 200 && res.status < 300,
  );
  if (succeeded.length < 2) {
    return { isRace: false, reasons: [] };
  }

  const reasons: string[] = [];
  const countersByKey = new Map<string, number[]>();
  const negativeFindings: string[] = [];

  for (const res of succeeded) {
    for (const reading of parseStateCountersFromResponse(res)) {
      const existing = countersByKey.get(reading.key) ?? [];
      existing.push(reading.value);
      countersByKey.set(reading.key, existing);
      if (reading.value < 0) {
        negativeFindings.push(`${sanitizeForTerminal(reading.key)}=${reading.value}`);
      }
    }
  }

  // Proof 1: Any negative balance / remaining / stock / inventory value is conclusive over-deduction.
  if (negativeFindings.length > 0) {
    reasons.push(`over-deduction detected (${Array.from(new Set(negativeFindings)).join(', ')})`);
  }

  const exhaustedAfterBurst = EXHAUSTED_STATUSES.has(options.followUp.status);
  const followUpCounters = new Map<string, number>();
  if (options.followUp.status >= 200 && options.followUp.status < 300) {
    for (const reading of parseStateCountersFromResponse(options.followUp)) {
      followUpCounters.set(reading.key, reading.value);
      if (reading.value < 0) {
        reasons.push(
          `over-deduction persisted on follow-up (${sanitizeForTerminal(reading.key)}=${reading.value})`,
        );
      }
    }
  }

  // Proof 2: When numeric state counters ARE returned across >= 2 concurrent 2xx responses:
  // - Strictly distinct non-negative values (e.g. 75, 50, 25, 0) indicate atomic serialization,
  //   even if the resource happens to run out before the follow-up.
  // - Duplicate post-mutation values combined with non-idempotent follow-up behavior (exhausted OR
  //   further decremented) prove a lost-update / TOCTOU race.
  if (countersByKey.size > 0) {
    for (const [key, values] of countersByKey.entries()) {
      if (values.length < 2) {
        continue;
      }
      const uniqueValues = new Set(values);
      if (uniqueValues.size < values.length) {
        const followUpValue = followUpCounters.get(key);
        const followUpMutated =
          followUpValue !== undefined && !uniqueValues.has(followUpValue);
        if (exhaustedAfterBurst || followUpMutated) {
          reasons.push(
            `concurrent lost-update collision on ${sanitizeForTerminal(key)} (observed duplicate values: ${values.slice(0, 5).join(', ')})`,
          );
        }
      }
    }

    if (reasons.length > 0 && exhaustedAfterBurst) {
      reasons.push(`sequential follow-up rejected with HTTP ${options.followUp.status}`);
    }
    return { isRace: reasons.length > 0, reasons };
  }

  // Proof 3: Opaque responses (no numeric balance/stock counter in JSON, or non-JSON bodies).
  // Distinguish single-use races from safe atomic multi-unit stores:
  // - If 0 requests were rejected during the burst (every concurrent request bypassed the guard)
  //   and the sequential follow-up was immediately rejected, that indicates a single-use TOCTOU race.
  // - If some requests were rejected during the burst, only flag when the follow-up body explicitly
  //   indicates a single-use / already-redeemed conflict (not generic multi-unit stock exhaustion).
  const rejectedDuringBurst = options.burstResponses.filter((res) =>
    EXHAUSTED_STATUSES.has(res.status),
  ).length;

  if (exhaustedAfterBurst) {
    if (rejectedDuringBurst === 0) {
      reasons.push(
        `all ${succeeded.length} concurrent requests succeeded with 0 rejections, then sequential follow-up was rejected with HTTP ${options.followUp.status}`,
      );
    } else if (SINGLE_USE_CONFLICT_RE.test(options.followUp.bodyText)) {
      reasons.push(
        `${succeeded.length} concurrent requests succeeded before single-use conflict on follow-up (HTTP ${options.followUp.status})`,
      );
    }
  }

  return { isRace: reasons.length > 0, reasons };
}

async function fireSynchronizedBurst(
  baseUrl: string,
  path: string,
  body: string,
  concurrency: number,
  signal?: AbortSignal,
): Promise<{
  readonly responses: readonly HttpProbeResponse[];
  readonly errors: readonly string[];
}> {
  throwIfAborted(signal, 'Double-spend race check aborted.');

  let releaseGate: () => void = () => {
    // Assigned synchronously inside Promise executor.
  };
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const tasks = Array.from({ length: concurrency }, async () => {
    await gate;
    throwIfAborted(signal, 'Double-spend race check aborted.');
    return probeHttp({
      baseUrl,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      ...(signal !== undefined ? { signal } : {}),
    });
  });

  await Promise.resolve();
  releaseGate();

  const settled = await Promise.allSettled(tasks);
  throwIfAborted(signal, 'Double-spend race check aborted.');

  const responses: HttpProbeResponse[] = [];
  const errors: string[] = [];

  for (const item of settled) {
    if (item.status === 'fulfilled') {
      responses.push(item.value);
    } else {
      const reason = item.reason instanceof Error ? item.reason.message : String(item.reason);
      errors.push(sanitizeForTerminal(reason));
    }
  }

  return { responses, errors };
}

/** Creates the double-spend / single-use race condition check with configurable concurrency. */
export function createDoubleSpendRaceCheck(options: DoubleSpendRaceOptions = {}): CheckPlugin {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  if (!Number.isSafeInteger(concurrency) || concurrency < 2) {
    throw new RangeError(
      `concurrency must be an integer >= 2, received ${String(concurrency)}.`,
    );
  }

  return {
    id: CHECK_ID,
    name: 'Double-Spend & Single-Use Race Condition',
    category: 'concurrency',
    requiresServer: true,
    needsApiRoutes: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const req = requireLoadTargetUrl(ctx, CHECK_ID, startedAt);
      if (!req.ok) {
        return req.skippedResult;
      }

      const targets: Array<{ readonly urlPath: string; readonly filePath: string }> = [];
      const seen = new Set<string>();

      for (const route of ctx.discovery.apiRoutes) {
        if (isRouteIgnored(route.urlPath, ctx.ignoredRoutes)) {
          continue;
        }
        if (route.router !== 'pages' && !route.methods.includes('POST')) {
          continue;
        }
        if (!isTransactionalRoute(route.urlPath)) {
          continue;
        }
        const materialized = materializeRoutePath(route.urlPath);
        if (!seen.has(materialized)) {
          seen.add(materialized);
          targets.push({ urlPath: materialized, filePath: route.filePath });
        }
      }

      if (targets.length === 0) {
        return {
          id: CHECK_ID,
          passed: true,
          severity: 'info',
          summary: 'No transactional POST API routes discovered to race-test.',
          evidence: 'Zero discovered POST API routes matched redeem/checkout/coupon/transfer keywords.',
          durationMs: elapsedMs(startedAt),
        };
      }

      const raceFindings: string[] = [];
      const unexercised: string[] = [];
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];
      const warnings: string[] = [];

      for (const target of targets) {
        throwIfAborted(ctx.signal, 'Double-spend race check aborted.');
        const safePath = sanitizeForTerminal(target.urlPath);
        try {
          const { body, readWarning } = await buildTransactionalPayload(
            ctx.discovery.rootDir,
            target.filePath,
            {
              probeUser: DOUBLE_SPEND_PROBE_USER,
              probeCode: DOUBLE_SPEND_PROBE_CODE,
            },
          );
          if (readWarning !== undefined) {
            warnings.push(readWarning);
          }

          const burst = await fireSynchronizedBurst(
            req.localUrl,
            target.urlPath,
            body,
            concurrency,
            ctx.signal,
          );

          if (burst.errors.length > 0 && burst.responses.length === 0) {
            probeErrors.push(`POST ${safePath}: ${burst.errors[0]}`);
            continue;
          }

          const succeeded = burst.responses.filter(
            (res) => res.status >= 200 && res.status < 300,
          );
          if (succeeded.length < 2) {
            if (burst.errors.length > 0) {
              probeErrors.push(`POST ${safePath}: ${burst.errors[0]}`);
            } else if (succeeded.length === 0) {
              // Nothing got through to the handler (login required, validation error, 404...), so no race was tested.
              const statuses = Array.from(new Set(burst.responses.map((res) => res.status))).sort(
                (a, b) => a - b,
              );
              unexercised.push(`POST ${safePath} (HTTP ${statuses.join('/')})`);
            }
            continue;
          }

          throwIfAborted(ctx.signal, 'Double-spend race check aborted.');
          const followUp = await probeHttp({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
          });
          throwIfAborted(ctx.signal, 'Double-spend race check aborted.');

          const assessment = assessRaceResponses({
            burstResponses: burst.responses,
            followUp,
          });

          if (assessment.isRace) {
            raceFindings.push(
              `POST ${safePath} allowed ${succeeded.length}/${concurrency} concurrent 2xx mutations (${assessment.reasons.join('; ')})`,
            );
            affectedTargets.push(safePath);
          } else if (burst.errors.length > 0) {
            probeErrors.push(
              `POST ${safePath}: ${burst.errors.length} burst request(s) failed (${burst.errors[0]})`,
            );
          }
        } catch (error: unknown) {
          if (isSignalAborted(ctx.signal)) {
            throw error;
          }
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`POST ${safePath}: ${sanitizeForTerminal(detail)}`);
        }
      }

      if (raceFindings.length > 0) {
        const evidenceParts = [
          ...raceFindings,
          ...(probeErrors.length > 0 ? [`Probe errors: ${probeErrors.join('; ')}`] : []),
        ];
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'critical',
          summary: `Double-spend or single-use race condition detected on ${raceFindings.length} route(s).`,
          evidence: evidenceParts.join('; '),
          affectedTarget: affectedTargets.join(', '),
          fixHint:
            'Wrap balance checks and deductions in atomic database transactions (`UPDATE ... WHERE balance >= amount`) or row-level locks (`SELECT ... FOR UPDATE`), plus idempotency keys.',
          durationMs: elapsedMs(startedAt),
        };
      }

      if (probeErrors.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'high',
          summary: `Concurrency race probe hit errors on ${probeErrors.length} endpoint(s).`,
          evidence: probeErrors.join('; '),
          fixHint: 'Verify the target server stays stable under simultaneous requests.',
          durationMs: elapsedMs(startedAt),
        };
      }

      if (unexercised.length === targets.length) {
        return {
          id: CHECK_ID,
          passed: true,
          skipped: true,
          severity: 'info',
          summary:
            'No transactional route could be exercised: no request got past login or validation, so no race was tested.',
          evidence: [
            `Not exercised: ${unexercised.join(', ')}.`,
            'This probe sends no login credentials, so routes that need a signed-in user are not covered; test them by hand.',
            ...warnings,
          ].join(' '),
          durationMs: elapsedMs(startedAt),
        };
      }

      const exercisedCount = targets.length - unexercised.length;
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary:
          unexercised.length > 0
            ? `Tested ${exercisedCount} of ${targets.length} transactional route(s) with ${concurrency} simultaneous requests without double-spend; ${unexercised.length} could not be exercised.`
            : `Tested ${targets.length} transactional route(s) with ${concurrency} simultaneous requests without double-spend.`,
        evidence: [
          `Race-tested ${targets.map((t) => `POST ${sanitizeForTerminal(t.urlPath)}`).join(', ')}.`,
          ...(unexercised.length > 0 ? [`Not exercised: ${unexercised.join(', ')}.`] : []),
          ...warnings,
        ].join(' '),
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const doubleSpendRaceCheck: CheckPlugin = createDoubleSpendRaceCheck();
