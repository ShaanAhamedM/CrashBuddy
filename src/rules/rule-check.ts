import { buildFailResult, type ProjectFinding } from '../checks/project/findings.js';
import { makePassResult, makeSkippedResult } from '../checks/project/project-files.js';
import type { CheckCategory, CheckContext, CheckPlugin, CheckResult } from '../types/check.js';
import type { CompiledRule, RuleArea } from './rule-types.js';
import { getRuleScan, ruleAppliesToProject } from './scan.js';

const CATEGORY_BY_AREA: Readonly<Record<RuleArea, CheckCategory>> = {
  security: 'config',
  reliability: 'chaos',
  quality: 'config',
};

function placesText(count: number): string {
  return count === 1 ? '1 place' : `${String(count)} places`;
}

/**
 * Turns one rule into a check. All rules share one scan of the project (`getRuleScan`), so adding
 * rules does not add file reads.
 */
export function makeRuleCheck(
  compiled: CompiledRule,
  allRules: readonly CompiledRule[],
): CheckPlugin {
  const { rule, checkId } = compiled;
  return {
    id: checkId,
    name: rule.title,
    category: CATEGORY_BY_AREA[rule.area],
    description: rule.description,
    requiresServer: false,
    appliesTo: (ctx: CheckContext): boolean =>
      ruleAppliesToProject(compiled, ctx.discovery.projectFiles),
    async run(ctx: CheckContext): Promise<CheckResult> {
      const startedAt = performance.now();
      if (!ruleAppliesToProject(compiled, ctx.discovery.projectFiles)) {
        return makeSkippedResult(
          checkId,
          startedAt,
          `no ${rule.files.join(' or ')} files in this project`,
        );
      }
      const scan = await getRuleScan(ctx, allRules);
      const hits = scan.hits.get(checkId) ?? [];
      const filesRead = scan.filesRead.get(checkId) ?? 0;
      if (hits.length === 0) {
        return makePassResult(
          checkId,
          startedAt,
          `${rule.title}: none found.`,
          `Checked ${String(filesRead)} file(s).`,
        );
      }
      const findings: ProjectFinding[] = hits.map((hit) => ({
        relPath: hit.relPath,
        line: hit.line,
        severity: rule.severity,
        message: `${hit.relPath}:${String(hit.line)}  ${rule.message}`,
      }));
      return buildFailResult(findings, {
        id: checkId,
        startedAt,
        summary: `${rule.title} (${placesText(hits.length)}).`,
        fixHint: rule.fix,
        partial: scan.partial,
      });
    },
  };
}
