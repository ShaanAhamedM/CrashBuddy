import type { ServiceKind } from '../../services/service-config.js';
import type { CheckContext, CheckPlugin, CheckResult, CheckSeverity } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';
import {
  describeAnswer,
  VERDICT_FIX_HINTS,
  VERDICT_SEVERITY,
  worstSeverity,
  type FaultVerdict,
} from './fault-judge.js';
import { getFaultRun, type FaultRun, type ServiceRun } from './fault-run.js';
import { faultTimingsOf } from './timings.js';

const MAX_EVIDENCE_LINES = 12;

interface FaultGroup {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: ServiceKind;
  /** The faults of this kind of service that belong to this check. */
  readonly faults: readonly string[];
  /** Finishes the sentence "when the service ..." in summaries. */
  readonly whenIt: string;
}

/** What went wrong with one page, or with the whole app. */
type FindingKind = FaultVerdict | 'app-died';

interface Finding {
  readonly kind: Exclude<FindingKind, 'fine'>;
  readonly service: string;
  readonly fault: string;
  readonly route?: string;
  readonly line: string;
}

/** The order in which findings are named in a summary: the worst first. */
const HEADLINE_ORDER: readonly Exclude<FindingKind, 'fine'>[] = [
  'app-died',
  'hung',
  'dropped',
  'leaked-trace',
  'waited-too-long',
];

function severityOf(kind: Exclude<FindingKind, 'fine'>): CheckSeverity {
  return kind === 'app-died' ? 'high' : VERDICT_SEVERITY[kind];
}

function fixHintFor(kind: Exclude<FindingKind, 'fine'>): string {
  return kind === 'app-died' ? VERDICT_FIX_HINTS.dropped : VERDICT_FIX_HINTS[kind];
}

function headlineFor(finding: Finding, group: FaultGroup): string {
  const quoted = `"${finding.service}"`;
  switch (finding.kind) {
    case 'app-died':
      return `Your app stopped answering when ${quoted} ${group.whenIt}.`;
    case 'dropped':
      return `Your app dropped visitors' connections when ${quoted} ${group.whenIt}.`;
    case 'hung':
      return `Pages hung with no answer when ${quoted} ${group.whenIt}.`;
    case 'leaked-trace':
      return `Pages showed an error trace to visitors when ${quoted} ${group.whenIt}.`;
    case 'waited-too-long':
      return `Pages waited the full delay for ${quoted} instead of giving up.`;
  }
}

function findingsFor(run: ServiceRun, group: FaultGroup): Finding[] {
  const findings: Finding[] = [];
  for (const outcome of run.outcomes) {
    if (!group.faults.includes(outcome.fault)) {
      continue;
    }
    if (outcome.appDied) {
      findings.push({
        kind: 'app-died',
        service: run.name,
        fault: outcome.fault,
        line: `${run.name} · ${outcome.fault}: the app stopped answering and did not come back`,
      });
      continue;
    }
    for (const page of outcome.pages) {
      if (page.verdict === 'fine') {
        continue;
      }
      findings.push({
        kind: page.verdict,
        service: run.name,
        fault: outcome.fault,
        route: page.route,
        line: `${run.name} · ${outcome.fault} · ${page.route}: ${describeAnswer(page.answer)}`,
      });
    }
  }
  return findings;
}

function skipped(id: string, startedAt: number, summary: string, evidence: string): CheckResult {
  return {
    id,
    passed: true,
    skipped: true,
    severity: 'info',
    summary,
    evidence,
    durationMs: elapsedMs(startedAt),
  };
}

/** Why there is nothing to run, in words the user can act on. */
export function whyNoFaultRun(ctx: CheckContext): string {
  if (ctx.services === undefined || ctx.services.services.length === 0) {
    return ctx.services === undefined
      ? 'No "services" are listed in crashbuddy.json. List the outside services and databases your app depends on, and CrashBuddy will break them on purpose. See docs/services.md.'
      : 'None of the listed services could be set up. The warnings above say why.';
  }
  return 'CrashBuddy needs to start your app itself (not --url) so it can give the app the stand-in addresses.';
}

function listEvidence(lines: readonly string[]): string {
  const shown = lines.slice(0, MAX_EVIDENCE_LINES);
  const more = lines.length - shown.length;
  return [...shown, ...(more > 0 ? [`(${String(more)} more)`] : [])].join('\n');
}

function resultForGroup(group: FaultGroup, run: FaultRun, startedAt: number): CheckResult {
  const runs = run.services.filter((service) => service.kind === group.kind);
  if (runs.length === 0) {
    const label = group.kind === 'fake-api' ? 'fake-api' : 'proxy';
    return skipped(
      group.id,
      startedAt,
      `Skipped: no "${label}" service is listed in crashbuddy.json.`,
      `Add a service with "kind": "${label}" to test this. See docs/services.md.`,
    );
  }
  const tested = runs.filter((service) => service.usedBy.length > 0);
  if (tested.length === 0) {
    const reason = runs.find((service) => service.notTestedBecause !== undefined)?.notTestedBecause;
    return skipped(
      group.id,
      startedAt,
      reason !== undefined
        ? `Skipped: ${reason}.`
        : 'Skipped: no page used the listed service while CrashBuddy visited them.',
      reason !== undefined
        ? 'Fix that first, then run this check again.'
        : 'The app may take the service address from its code instead of the environment variable, or use the service only when something is submitted. CrashBuddy only visits pages (GET).',
    );
  }

  // When the app died and could not be brought back, later faults were never tried. Saying such a
  // group passed would be wrong, so it is skipped with the reason.
  const tried = tested.filter((service) =>
    service.outcomes.some((outcome) => group.faults.includes(outcome.fault)),
  );
  if (tried.length === 0) {
    return skipped(
      group.id,
      startedAt,
      `Skipped: ${run.stoppedBecause ?? 'none of its faults could be tried'}.`,
      'Fix that first, then run this check again.',
    );
  }

  const findings = tried.flatMap((service) => findingsFor(service, group));
  const pageCount = new Set(tried.flatMap((service) => service.usedBy)).size;

  if (findings.length === 0) {
    const names = tried.map((service) => `"${service.name}"`).join(', ');
    const lines = tried.flatMap((service) =>
      service.outcomes
        .filter((outcome) => group.faults.includes(outcome.fault))
        .flatMap((outcome) =>
          outcome.pages.map(
            (page) =>
              `${service.name} · ${outcome.fault} · ${page.route}: ${describeAnswer(page.answer)}`,
          ),
        ),
    );
    return {
      id: group.id,
      passed: true,
      severity: 'info',
      summary: `Your app coped when ${names} ${group.whenIt}, on ${String(pageCount)} page${pageCount === 1 ? '' : 's'}.`,
      evidence: listEvidence(lines),
      durationMs: elapsedMs(startedAt),
    };
  }

  const headline = HEADLINE_ORDER.map((kind) => findings.find((f) => f.kind === kind)).find(
    (finding): finding is Finding => finding !== undefined,
  );
  if (headline === undefined) {
    throw new Error('A failing result always has a finding.');
  }
  const affected = findings.find((finding) => finding.route !== undefined)?.route;
  return {
    id: group.id,
    passed: false,
    severity: worstSeverity(findings.map((finding) => severityOf(finding.kind))),
    summary: headlineFor(headline, group),
    evidence: listEvidence(findings.map((finding) => finding.line)),
    ...(affected !== undefined ? { affectedTarget: affected } : {}),
    fixHint: fixHintFor(headline.kind),
    durationMs: elapsedMs(startedAt),
  };
}

function faultCheck(group: FaultGroup): CheckPlugin {
  return {
    id: group.id,
    name: group.name,
    category: 'chaos',
    description: group.description,
    requiresServer: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      const pending = getFaultRun(ctx);
      if (pending === undefined) {
        return skipped(
          group.id,
          startedAt,
          'Skipped: there are no stand-in services to break.',
          whyNoFaultRun(ctx),
        );
      }
      return resultForGroup(group, await pending, startedAt);
    },
  };
}

export const outsideServiceErrorsCheck = faultCheck({
  id: 'underneath/outside-service-errors',
  name: 'Outside Service Errors',
  description:
    'Makes a fake outside service answer 500, answer 429 or drop the line, and checks the app does not crash, hang or leak an error trace.',
  kind: 'fake-api',
  faults: ['error-500', 'error-429', 'reset'],
  whenIt: 'returned errors or dropped the line',
});

export const outsideServiceBadAnswersCheck = faultCheck({
  id: 'underneath/outside-service-bad-answers',
  name: 'Outside Service Bad Answers',
  description:
    'Makes a fake outside service answer with an empty or garbled body, and checks the app copes with an answer it cannot read.',
  kind: 'fake-api',
  faults: ['garbage', 'empty'],
  whenIt: 'sent an empty or garbled answer',
});

export const outsideServiceSlowCheck = faultCheck({
  id: 'underneath/outside-service-slow',
  name: 'Outside Service Slow or Silent',
  description:
    'Makes a fake outside service answer after 8 seconds or never, and checks the app gives up instead of waiting forever.',
  kind: 'fake-api',
  faults: ['slow', 'hang'],
  whenIt: 'was slow or went silent',
});

export const dependencyDownCheck = faultCheck({
  id: 'underneath/dependency-down',
  name: 'Database or Cache Down',
  description:
    'Cuts the connection to a local database or cache and checks the app does not crash, hang or leak an error trace.',
  kind: 'proxy',
  faults: ['down'],
  whenIt: 'went down',
});

export const dependencySlowCheck = faultCheck({
  id: 'underneath/dependency-slow',
  name: 'Database or Cache Slow',
  description:
    'Slows the connection to a local database or cache by 3 seconds and checks the app does not crash, hang or leak an error trace.',
  kind: 'proxy',
  faults: ['slow'],
  whenIt: 'became slow',
});

const RECOVERY_ID = 'underneath/recovery';

/** After each fault the service was put back. Every page that used it must work again. */
export const recoveryCheck: CheckPlugin = {
  id: RECOVERY_ID,
  name: 'Recovers After an Outage',
  category: 'chaos',
  description:
    'Puts a broken service back and checks the pages that use it work again within 5 seconds, without a restart.',
  requiresServer: true,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const pending = getFaultRun(ctx);
    if (pending === undefined) {
      return skipped(
        RECOVERY_ID,
        startedAt,
        'Skipped: there are no stand-in services to break.',
        whyNoFaultRun(ctx),
      );
    }
    const run = await pending;
    const tested = run.services.filter((service) => service.outcomes.length > 0);
    if (tested.length === 0) {
      return skipped(
        RECOVERY_ID,
        startedAt,
        'Skipped: no page used the listed services, so there was nothing to recover.',
        'See the other "underneath" checks for why.',
      );
    }

    const stuck = tested.flatMap((service) =>
      service.outcomes.flatMap((outcome) =>
        outcome.stuckRoutes.map((route) => ({
          service: service.name,
          fault: outcome.fault,
          route,
        })),
      ),
    );
    const waitSeconds = String(faultTimingsOf(ctx).recoveryWaitMs / 1000);
    const trials = tested.reduce((sum, service) => sum + service.outcomes.length, 0);
    if (stuck.length === 0) {
      return {
        id: RECOVERY_ID,
        passed: true,
        severity: 'info',
        summary: `Every page worked again within ${waitSeconds} seconds after each of ${String(trials)} outages.`,
        evidence: tested
          .map(
            (service) =>
              `${service.name}: ${String(service.outcomes.length)} outages, all recovered`,
          )
          .join('\n'),
        durationMs: elapsedMs(startedAt),
      };
    }
    const first = stuck[0];
    return {
      id: RECOVERY_ID,
      passed: false,
      severity: 'high',
      summary: `"${first?.route ?? ''}" kept failing after "${first?.service ?? ''}" came back.`,
      evidence: listEvidence(
        stuck.map(
          (item) =>
            `${item.service} · ${item.fault} · ${item.route}: still failing ${waitSeconds} s after the service was back`,
        ),
      ),
      ...(first !== undefined ? { affectedTarget: first.route } : {}),
      fixHint:
        'Make your code reconnect on its own. A connection pool or client that gives up after one failure needs to retry, and a call that waited forever may be holding a worker for good.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
