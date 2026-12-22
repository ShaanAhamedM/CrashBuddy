import type { CheckPlugin } from '../types/check.js';
import { compileRules } from './compile.js';
import { COMPILED_LANGUAGE_RULES } from './packs/compiled-languages.js';
import { INFRASTRUCTURE_RULES } from './packs/infrastructure.js';
import { JAVASCRIPT_RULES } from './packs/javascript.js';
import { LAUNCH_LEFTOVER_RULES } from './packs/launch-leftovers.js';
import { PHP_RULES } from './packs/php.js';
import { PYTHON_RULES } from './packs/python.js';
import { RUBY_RULES } from './packs/ruby.js';
import { WEB_FRAMEWORK_RULES } from './packs/web-frameworks.js';
import { makeRuleCheck } from './rule-check.js';
import type { CompiledRule, Rule } from './rule-types.js';

/** Every built-in rule. To add a check, add a rule to the right pack (see docs/rules.md). */
export const ALL_RULES: readonly Rule[] = [
  ...JAVASCRIPT_RULES,
  ...PYTHON_RULES,
  ...PHP_RULES,
  ...RUBY_RULES,
  ...COMPILED_LANGUAGE_RULES,
  ...INFRASTRUCTURE_RULES,
  ...WEB_FRAMEWORK_RULES,
  ...LAUNCH_LEFTOVER_RULES,
];

/** All rules, checked and ready. A broken rule throws here, so tests and the first run catch it. */
export const COMPILED_RULES: readonly CompiledRule[] = compileRules(ALL_RULES);

/** One check per rule, registered with the other built-in checks. */
export const RULE_CHECK_PLUGINS: readonly CheckPlugin[] = COMPILED_RULES.map((compiled) =>
  makeRuleCheck(compiled, COMPILED_RULES),
);
