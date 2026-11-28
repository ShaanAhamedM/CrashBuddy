import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { isIdent, isPunct, tokenize } from '../../discovery/js-tokenizer.js';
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

const TRANSACTIONAL_SEGMENT_RE =
  /(?:^|[-_])(?:redeem|checkout|claim|coupon|transfer|withdraw|purchase|spend|credit)(?:$|[-_])/i;

const NEGATIVE_STATE_KEY_RE =
  /balance|remaining|credit|credits|points|available|stock|inventory/i;

const EXHAUSTED_STATUSES = new Set([400, 409, 422]);

export interface DoubleSpendRaceOptions {
  readonly concurrency?: number;
}

function isTransactionalRoute(urlPath: string): boolean {
  return urlPath
    .split('/')
    .some((segment) => TRANSACTIONAL_SEGMENT_RE.test(segment.toLowerCase()));
}

async function buildTransactionalPayload(
  rootDir: string,
  filePath: string,
): Promise<string> {
  const payload: Record<string, unknown> = {
    amount: 60,
    quantity: 1,
    points: 60,
    coupon: 'SAVE50',
    couponCode: 'SAVE50',
    code: 'SAVE50',
    userId: 'user-1',
  };

  try {
    const source = await readFile(join(rootDir, filePath), 'utf8');
    const tokens = tokenize(source);
    for (let i = 0; i < tokens.length - 2; i += 1) {
      const obj = tokens[i];
      const dot = tokens[i + 1];
      const prop = tokens[i + 2];
      if (!isIdent(obj, 'body') || !isPunct(dot, '.') || prop?.kind !== 'identifier') {
        continue;
      }
      const key = prop.value;
      if (key in payload) {
        continue;
      }
      if (/^(?:price|total|value|credits|cost|qty|count)$/i.test(key)) {
        payload[key] = 60;
      } else if (/^(?:voucher|promo|promocode|accountid|itemid|token)$/i.test(key)) {
        payload[key] = 'SAVE50';
      }
    }
  } catch (error: unknown) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      throw error;
    }
  }

  return JSON.stringify(payload);
}

function findNegativeBalanceFields(
  value: unknown,
  found: string[],
  visited: Set<unknown> = new Set(),
): void {
  if (typeof value !== 'object' || value === null || visited.has(value)) {
    return;
  }
  visited.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      findNegativeBalanceFields(item, found, visited);
    }
    return;
  }

  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'number' && Number.isFinite(entry) && entry < 0) {
      if (NEGATIVE_STATE_KEY_RE.test(key)) {
        found.push(`${key}=${entry}`);
      }
    } else if (typeof entry === 'object' && entry !== null) {
      findNegativeBalanceFields(entry, found, visited);
    }
  }
}

function inspectOverDeduction(responses: readonly HttpProbeResponse[]): string | undefined {
  for (const res of responses) {
    const trimmed = res.bodyText.trim();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const negatives: string[] = [];
      findNegativeBalanceFields(parsed, negatives);
      if (negatives.length > 0) {
        return `over-deduction detected (${negatives.join(', ')})`;
      }
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) {
        throw error;
      }
    }
  }
  return undefined;
}

async function fireSynchronizedBurst(
  baseUrl: string,
  path: string,
  body: string,
  concurrency: number,
): Promise<{
  readonly responses: readonly HttpProbeResponse[];
  readonly errors: readonly string[];
}> {
  let releaseGate: () => void = () => {
    // Assigned synchronously inside Promise executor.
  };
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });

  const tasks = Array.from({ length: concurrency }, async () => {
    await gate;
    return probeHttp({
      baseUrl,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
  });

  await Promise.resolve();
  releaseGate();

  const settled = await Promise.allSettled(tasks);
  const responses: HttpProbeResponse[] = [];
  const errors: string[] = [];

  for (const item of settled) {
    if (item.status === 'fulfilled') {
      responses.push(item.value);
    } else {
      const reason =
        item.reason instanceof Error ? item.reason.message : String(item.reason);
      errors.push(sanitizeForTerminal(reason));
    }
  }

  return { responses, errors };
}

/** Creates the double-spend / single-use race condition check with configurable concurrency. */
export function createDoubleSpendRaceCheck(
  options: DoubleSpendRaceOptions = {},
): CheckPlugin {
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  return {
    id: CHECK_ID,
    name: 'Double-Spend & Single-Use Race Condition',
    category: 'concurrency',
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
      const affectedTargets: string[] = [];
      const probeErrors: string[] = [];

      for (const target of targets) {
        try {
          const body = await buildTransactionalPayload(ctx.discovery.rootDir, target.filePath);
          const burst = await fireSynchronizedBurst(
            req.localUrl,
            target.urlPath,
            body,
            concurrency,
          );

          if (burst.errors.length > 0 && burst.responses.length === 0) {
            probeErrors.push(`POST ${target.urlPath}: ${burst.errors[0]}`);
            continue;
          }

          const succeeded = burst.responses.filter(
            (res) => res.status >= 200 && res.status < 300,
          );
          if (succeeded.length < 2) {
            if (burst.errors.length > 0) {
              probeErrors.push(`POST ${target.urlPath}: ${burst.errors[0]}`);
            }
            continue;
          }

          const overDeduction = inspectOverDeduction(succeeded);
          const followUp = await probeHttp({
            baseUrl: req.localUrl,
            path: target.urlPath,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
          });
          const exhaustedAfterBurst = EXHAUSTED_STATUSES.has(followUp.status);

          if (overDeduction !== undefined || exhaustedAfterBurst) {
            const reasons: string[] = [];
            if (overDeduction !== undefined) {
              reasons.push(overDeduction);
            }
            if (exhaustedAfterBurst) {
              reasons.push(`sequential follow-up rejected with HTTP ${followUp.status}`);
            }
            raceFindings.push(
              `POST ${target.urlPath} allowed ${succeeded.length}/${concurrency} concurrent 2xx mutations (${reasons.join('; ')})`,
            );
            affectedTargets.push(target.urlPath);
          }
        } catch (error: unknown) {
          const detail = error instanceof Error ? error.message : String(error);
          probeErrors.push(`POST ${target.urlPath}: ${sanitizeForTerminal(detail)}`);
        }
      }

      if (raceFindings.length > 0) {
        return {
          id: CHECK_ID,
          passed: false,
          severity: 'critical',
          summary: `Double-spend or single-use race condition detected on ${raceFindings.length} route(s).`,
          evidence: raceFindings.join('; '),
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

      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `Tested ${targets.length} transactional route(s) with ${concurrency} simultaneous requests without double-spend.`,
        evidence: `Race-tested ${targets.map((t) => `POST ${t.urlPath}`).join(', ')}.`,
        durationMs: elapsedMs(startedAt),
      };
    },
  };
}

export const doubleSpendRaceCheck: CheckPlugin = createDoubleSpendRaceCheck();
