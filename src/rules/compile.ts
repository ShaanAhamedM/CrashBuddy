import type { CompiledRule, Rule, RuleArea } from './rule-types.js';

const ID_RE = /^[a-z0-9][a-z0-9-]{2,60}$/;
const MAX_PATTERN_LENGTH = 400;
const MAX_WINDOW = 10;
const MAX_TITLE_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 240;
const MAX_MESSAGE_LENGTH = 120;
const MAX_FIX_LENGTH = 400;

const ID_PREFIX_BY_AREA: Readonly<Record<RuleArea, string>> = {
  security: 'config',
  reliability: 'reliability',
  quality: 'quality',
};

/** The id of the check a rule becomes. The prefix puts it in the right score area. */
export function checkIdForRule(rule: Pick<Rule, 'id' | 'area'>): string {
  return `${ID_PREFIX_BY_AREA[rule.area]}/${rule.id}`;
}

function fail(rule: Rule, problem: string): never {
  throw new Error(`Rule "${rule.id}" is not valid: ${problem}.`);
}

function compilePattern(rule: Rule, name: string, source: string, flags: string): RegExp {
  if (source === '' || source.length > MAX_PATTERN_LENGTH) {
    fail(rule, `${name} must be 1 to ${String(MAX_PATTERN_LENGTH)} characters`);
  }
  try {
    return new RegExp(source, flags);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail(rule, `${name} does not compile (${detail})`);
  }
}

function checkText(rule: Rule, name: string, value: string, maxLength: number): void {
  if (value.trim() === '' || value.length > maxLength || /[\r\n]/.test(value)) {
    fail(rule, `${name} must be one line of 1 to ${String(maxLength)} characters`);
  }
}

/** Checks one rule and turns its patterns into regular expressions. Throws when it is not valid. */
export function compileRule(rule: Rule, options: { requireExamples?: boolean } = {}): CompiledRule {
  if (!ID_RE.test(rule.id)) {
    fail(rule, 'id must be lower-case words joined by dashes');
  }
  checkText(rule, 'title', rule.title, MAX_TITLE_LENGTH);
  checkText(rule, 'description', rule.description, MAX_DESCRIPTION_LENGTH);
  checkText(rule, 'message', rule.message, MAX_MESSAGE_LENGTH);
  checkText(rule, 'fix', rule.fix, MAX_FIX_LENGTH);
  if (rule.files.length === 0) {
    fail(rule, 'files must list at least one path ending');
  }
  for (const ending of rule.files) {
    if (ending === '' || ending !== ending.toLowerCase() || /\s/.test(ending)) {
      fail(rule, `file ending "${ending}" must be lower case with no spaces`);
    }
  }
  const flags = rule.flags ?? '';
  if (flags !== '' && flags !== 'i') {
    fail(rule, 'flags may only be "i"');
  }
  if (
    rule.window !== undefined &&
    (!Number.isInteger(rule.window) || rule.window < 0 || rule.window > MAX_WINDOW)
  ) {
    fail(rule, `window must be a whole number from 0 to ${String(MAX_WINDOW)}`);
  }
  if (rule.window !== undefined && rule.window > 0 && rule.unless === undefined) {
    fail(rule, 'window only makes sense together with unless');
  }
  if (
    options.requireExamples !== false &&
    (rule.examples.bad.length === 0 || rule.examples.good.length === 0)
  ) {
    fail(rule, 'examples need at least one bad and one good snippet');
  }

  return {
    rule,
    checkId: checkIdForRule(rule),
    pattern: compilePattern(rule, 'pattern', rule.pattern, flags),
    scanPattern: compilePattern(rule, 'pattern', rule.pattern, `${flags}g`),
    ...(rule.unless !== undefined
      ? { unless: compilePattern(rule, 'unless', rule.unless, flags) }
      : {}),
    ...(rule.requiresInFile !== undefined
      ? { requiresInFile: compilePattern(rule, 'requiresInFile', rule.requiresInFile, flags) }
      : {}),
    ...(rule.unlessInFile !== undefined
      ? { unlessInFile: compilePattern(rule, 'unlessInFile', rule.unlessInFile, flags) }
      : {}),
  };
}

/** Compiles a whole set of rules and makes sure no two of them would become the same check. */
export function compileRules(rules: readonly Rule[]): CompiledRule[] {
  const seen = new Set<string>();
  return rules.map((rule) => {
    const compiled = compileRule(rule);
    if (seen.has(compiled.checkId)) {
      throw new Error(`Rule "${rule.id}" is listed twice.`);
    }
    seen.add(compiled.checkId);
    return compiled;
  });
}
