import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CheckPlugin } from '../types/check.js';
import { compileRule } from './compile.js';
import { makeRuleCheck } from './rule-check.js';
import type { CompiledRule, Rule, RuleArea, RuleSeverity } from './rule-types.js';
import { scanContent } from './scan.js';

/** The file a project uses to add its own checks. */
export const PROJECT_RULES_FILE = 'crashbuddy.rules.json';

const MAX_FILE_BYTES = 200 * 1024;
const MAX_RULES = 50;
const MAX_ID_LENGTH = 50;
/** Every project rule gets this in its id, so it can never collide with a built-in check. */
export const PROJECT_RULE_ID_PREFIX = 'custom-';

const AREAS: readonly RuleArea[] = ['security', 'reliability', 'quality'];
const SEVERITIES: readonly RuleSeverity[] = ['critical', 'high', 'medium', 'low'];
const KNOWN_FIELDS = new Set([
  'id',
  'area',
  'title',
  'description',
  'severity',
  'files',
  'pattern',
  'flags',
  'unless',
  'window',
  'requiresInFile',
  'unlessInFile',
  'message',
  'fix',
  'examples',
]);

export interface ProjectRulesResult {
  readonly plugins: readonly CheckPlugin[];
  /** Plain-words problems. A bad rule is left out and the others still load. */
  readonly warnings: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(raw: Record<string, unknown>, field: string, required = true): string | undefined {
  const value = raw[field];
  if (value === undefined && !required) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`"${field}" must be text`);
  }
  return value;
}

function textList(raw: Record<string, unknown>, field: string): string[] {
  const value = raw[field];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === 'string')) {
    throw new Error(`"${field}" must be a list of text`);
  }
  return value;
}

/** Turns one entry of the rules file into a Rule. Throws a plain-words message when it is wrong. */
function toRule(raw: unknown): Rule {
  if (!isRecord(raw)) {
    throw new Error('each rule must be an object');
  }
  for (const field of Object.keys(raw)) {
    if (!KNOWN_FIELDS.has(field)) {
      throw new Error(`unknown field "${field}"`);
    }
  }
  const userId = text(raw, 'id') ?? '';
  if (userId.length > MAX_ID_LENGTH) {
    throw new Error(`"id" must be at most ${String(MAX_ID_LENGTH)} characters`);
  }
  const title = text(raw, 'title') ?? '';
  const area = text(raw, 'area', false) ?? 'quality';
  if (!AREAS.some((candidate) => candidate === area)) {
    throw new Error(`"area" must be one of ${AREAS.join(', ')}`);
  }
  const severity = text(raw, 'severity') ?? '';
  if (!SEVERITIES.some((candidate) => candidate === severity)) {
    throw new Error(`"severity" must be one of ${SEVERITIES.join(', ')}`);
  }
  const window = raw['window'];
  if (window !== undefined && typeof window !== 'number') {
    throw new Error('"window" must be a number');
  }
  const flags = text(raw, 'flags', false);
  const unless = text(raw, 'unless', false);
  const requiresInFile = text(raw, 'requiresInFile', false);
  const unlessInFile = text(raw, 'unlessInFile', false);
  const examplesRaw = raw['examples'];
  let examples: Rule['examples'] = { bad: [], good: [] };
  if (examplesRaw !== undefined) {
    if (!isRecord(examplesRaw)) {
      throw new Error('"examples" must have "bad" and "good" lists');
    }
    examples = {
      bad: textList(examplesRaw, 'bad'),
      good: textList(examplesRaw, 'good'),
    };
  }
  return {
    id: `${PROJECT_RULE_ID_PREFIX}${userId}`,
    area: area as RuleArea,
    title,
    description: text(raw, 'description', false) ?? title,
    severity: severity as RuleSeverity,
    files: textList(raw, 'files'),
    pattern: text(raw, 'pattern') ?? '',
    ...(flags !== undefined ? { flags } : {}),
    ...(unless !== undefined ? { unless } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(requiresInFile !== undefined ? { requiresInFile } : {}),
    ...(unlessInFile !== undefined ? { unlessInFile } : {}),
    message: text(raw, 'message') ?? '',
    fix: text(raw, 'fix') ?? '',
    examples,
  };
}

/** Runs the rule's own examples, when it has them: bad ones must be found and good ones must not. */
function checkExamples(compiled: CompiledRule): void {
  const path = `example${compiled.rule.files[0] ?? ''}`;
  for (const bad of compiled.rule.examples.bad) {
    if (scanContent(compiled, path, bad).length === 0) {
      throw new Error(`the rule does not find the problem in its own bad example: ${bad}`);
    }
  }
  for (const good of compiled.rule.examples.good) {
    if (scanContent(compiled, path, good).length > 0) {
      throw new Error(`the rule flags its own good example: ${good}`);
    }
  }
}

/**
 * Reads `crashbuddy.rules.json` from the project and turns its rules into checks. A missing file
 * is normal and gives nothing. A bad file or a bad rule gives a warning, never an error, so the
 * rest of the audit still runs. Rules are plain patterns: they never run code.
 */
export async function loadProjectRules(projectDir: string): Promise<ProjectRulesResult> {
  const path = join(projectDir, PROJECT_RULES_FILE);
  let content: string;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      return { plugins: [], warnings: [] };
    }
    if (info.size > MAX_FILE_BYTES) {
      return {
        plugins: [],
        warnings: [
          `${PROJECT_RULES_FILE} is larger than ${String(MAX_FILE_BYTES / 1024)} KB, so it was ignored.`,
        ],
      };
    }
    content = await readFile(path, 'utf8');
  } catch {
    // No rules file (or one we cannot read) means no project rules.
    return { plugins: [], warnings: [] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return {
      plugins: [],
      warnings: [`${PROJECT_RULES_FILE} is not valid JSON, so it was ignored.`],
    };
  }
  const list = isRecord(parsed) ? parsed['rules'] : undefined;
  if (!Array.isArray(list)) {
    return {
      plugins: [],
      warnings: [`${PROJECT_RULES_FILE} must look like {"rules": [ ... ]}, so it was ignored.`],
    };
  }

  const warnings: string[] = [];
  if (list.length > MAX_RULES) {
    warnings.push(
      `${PROJECT_RULES_FILE} has more than ${String(MAX_RULES)} rules. Only the first ${String(MAX_RULES)} are used.`,
    );
  }
  const compiledRules: CompiledRule[] = [];
  const seen = new Set<string>();
  list.slice(0, MAX_RULES).forEach((entry: unknown, index) => {
    const label =
      isRecord(entry) && typeof entry['id'] === 'string'
        ? `"${entry['id']}"`
        : `number ${String(index + 1)}`;
    try {
      const compiled = compileRule(toRule(entry), { requireExamples: false });
      if (seen.has(compiled.checkId)) {
        throw new Error('this id is used twice');
      }
      checkExamples(compiled);
      seen.add(compiled.checkId);
      compiledRules.push(compiled);
    } catch (error: unknown) {
      const detail =
        error instanceof Error
          ? error.message.replace(/^Rule ".*?" is not valid: /, '')
          : 'unknown problem';
      warnings.push(`Project rule ${label} in ${PROJECT_RULES_FILE} was left out: ${detail}`);
    }
  });

  const plugins = compiledRules.map((compiled) => makeRuleCheck(compiled, compiledRules));
  return { plugins, warnings };
}
