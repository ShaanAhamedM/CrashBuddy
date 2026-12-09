import type { CheckSeverity } from '../types/check.js';

/** Which part of the score a rule counts towards. */
export type RuleArea = 'security' | 'reliability' | 'quality';

export type RuleSeverity = Exclude<CheckSeverity, 'info'>;

/**
 * Lines of file content that prove a rule works. Every `bad` snippet must produce a finding and
 * every `good` snippet must not. A snippet may span several lines.
 */
export interface RuleExamples {
  readonly bad: readonly string[];
  readonly good: readonly string[];
}

/** One cheap check, written as data. See docs/phase7-design.md. */
export interface Rule {
  /** Lower-case words joined by dashes. The check id is the area prefix plus this. */
  readonly id: string;
  readonly area: RuleArea;
  /** Short name of the problem. It becomes the issue title. */
  readonly title: string;
  /** One sentence for the check catalog. */
  readonly description: string;
  readonly severity: RuleSeverity;
  /** Path endings of the files to read, lower case, such as ".py" or "config/production.rb". */
  readonly files: readonly string[];
  /** Regular expression source, tried on one line at a time. */
  readonly pattern: string;
  /** Only "i" is allowed. */
  readonly flags?: string;
  /** Skip a hit when this also matches the line (and the lines in `window` after it). */
  readonly unless?: string;
  /** How many lines after the hit `unless` may also look at. 0 to 10, default 0. */
  readonly window?: number;
  /** Only report when the whole file also matches this. */
  readonly requiresInFile?: string;
  /** Do not report anything in a file that matches this. */
  readonly unlessInFile?: string;
  /** What is wrong, in a few words. Never includes the matched text, which could be a secret. */
  readonly message: string;
  /** How to fix it. */
  readonly fix: string;
  readonly examples: RuleExamples;
}

/** A rule with its patterns turned into regular expressions. */
export interface CompiledRule {
  readonly rule: Rule;
  /** The id of the check this rule becomes, such as "config/python-sql-fstring". */
  readonly checkId: string;
  readonly pattern: RegExp;
  /** The same pattern with the g flag, for finding every match on a line. */
  readonly scanPattern: RegExp;
  readonly unless?: RegExp;
  readonly requiresInFile?: RegExp;
  readonly unlessInFile?: RegExp;
}
