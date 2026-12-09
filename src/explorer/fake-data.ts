/** Description of a single HTML form field used to pick a fake input value. */
export interface FormFieldInfo {
  readonly tag: 'input' | 'textarea' | 'select';
  /** input type, lower-case ('text' when none; '' for textarea/select). */
  readonly type: string;
  readonly name: string;
  /** Visible label text or aria-label, may be ''. */
  readonly label: string;
  /** Placeholder text, may be ''. */
  readonly placeholder: string;
  readonly required: boolean;
  readonly min?: string;
  readonly max?: string;
  readonly maxLength?: number;
  readonly pattern?: string;
  /** For select: the option values in order (may include '' placeholder options). */
  readonly options?: readonly string[];
}

/** Action the form filler should take for a single field. */
export type FakeValue =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'check' }
  | { readonly kind: 'option'; readonly value: string }
  | { readonly kind: 'skip'; readonly reason: string };

interface CandidateText {
  readonly value: string;
  readonly mustFitMaxLength?: boolean;
}

interface TemporalRule {
  readonly fixed: string;
  readonly shape: RegExp;
}

interface KeywordRule {
  readonly keywords: readonly string[];
  readonly build: (sequence: number) => CandidateText;
}

const SKIP_BY_TYPE: ReadonlyMap<string, string> = new Map([
  ['hidden', 'not a field a person fills'],
  ['submit', 'not a field a person fills'],
  ['button', 'not a field a person fills'],
  ['image', 'not a field a person fills'],
  ['reset', 'not a field a person fills'],
  ['file', 'file uploads are not tried'],
  ['password', 'passwords are only filled from a test account'],
]);

const CHECK_TYPES: ReadonlySet<string> = new Set(['checkbox', 'radio']);

const FIXED_BY_TYPE: ReadonlyMap<string, TemporalRule> = new Map([
  ['date', { fixed: '2030-01-15', shape: /^\d{4}-\d{2}-\d{2}$/ }],
  ['time', { fixed: '10:30', shape: /^\d{2}:\d{2}(?::\d{2})?$/ }],
  [
    'datetime-local',
    { fixed: '2030-01-15T10:30', shape: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/ },
  ],
  ['month', { fixed: '2030-01', shape: /^\d{4}-\d{2}$/ }],
  ['week', { fixed: '2030-W03', shape: /^\d{4}-W\d{2}$/ }],
]);

const emailFor = (sequence: number): string => `crashbuddy+${String(sequence)}@example.test`;
const telFor = (sequence: number): string => `+1 555 010 ${String(sequence).padStart(4, '0')}`;
const urlFor = (sequence: number): string => `https://example.test/crashbuddy-${String(sequence)}`;
const messageFor = (sequence: number): string =>
  `This is a CrashBuddy test message ${String(sequence)}.`;

const KEYWORD_RULES: readonly KeywordRule[] = [
  { keywords: ['email'], build: (seq) => ({ value: emailFor(seq), mustFitMaxLength: true }) },
  { keywords: ['phone', 'mobile', 'tel'], build: (seq) => ({ value: telFor(seq) }) },
  {
    keywords: ['username', 'login', 'handle'],
    build: (seq) => ({ value: `crashbuddy_user${String(seq)}` }),
  },
  { keywords: ['first', 'given'], build: () => ({ value: 'CrashBuddy' }) },
  { keywords: ['last', 'surname', 'family'], build: () => ({ value: 'Tester' }) },
  {
    keywords: ['company', 'organization', 'organisation'],
    build: () => ({ value: 'CrashBuddy Labs' }),
  },
  { keywords: ['city', 'town'], build: () => ({ value: 'Testville' }) },
  { keywords: ['zip', 'postal', 'postcode'], build: () => ({ value: '12345' }) },
  { keywords: ['address', 'street'], build: () => ({ value: '1 Test Street' }) },
  { keywords: ['country'], build: () => ({ value: 'Testland' }) },
  // Generic "name" comes after the specific places so "Company name" is a company, not a person.
  { keywords: ['name', 'fullname'], build: () => ({ value: 'CrashBuddy Tester' }) },
  {
    keywords: ['url', 'website', 'link'],
    build: (seq) => ({ value: urlFor(seq), mustFitMaxLength: true }),
  },
  {
    keywords: ['age', 'quantity', 'qty', 'count', 'amount', 'price'],
    build: () => ({ value: '42' }),
  },
  { keywords: ['year'], build: () => ({ value: '2030' }) },
  { keywords: ['search', 'query', 'keyword'], build: () => ({ value: 'crashbuddy' }) },
  {
    keywords: ['subject', 'title'],
    build: (seq) => ({ value: `CrashBuddy test subject ${String(seq)}` }),
  },
  {
    keywords: ['message', 'comment', 'description', 'bio', 'note'],
    build: (seq) => ({ value: messageFor(seq) }),
  },
];

function normalizeSequence(sequence: number): number {
  return Number.isFinite(sequence) && sequence >= 0 ? Math.trunc(sequence) : 0;
}

function parseFiniteNumber(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === '') {
    return undefined;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function pickIntegerInRange(rawMin: string | undefined, rawMax: string | undefined): string {
  const min = parseFiniteNumber(rawMin);
  const max = parseFiniteNumber(rawMax);
  if (min !== undefined && max !== undefined) {
    if (min > max) {
      return String(Math.ceil(min));
    }
    const lo = Math.ceil(min);
    const hi = Math.floor(max);
    if (lo > hi) {
      return String(lo);
    }
    const mid = Math.round((min + max) / 2);
    return String(Math.min(hi, Math.max(lo, mid)));
  }
  if (min !== undefined) {
    return String(Math.floor(min) + 1);
  }
  if (max !== undefined) {
    return String(Math.ceil(max) - 1);
  }
  return '42';
}

function pickFixedWithBounds(
  rule: TemporalRule,
  rawMin: string | undefined,
  rawMax: string | undefined,
): string {
  const min = rawMin !== undefined && rule.shape.test(rawMin.trim()) ? rawMin.trim() : undefined;
  const max = rawMax !== undefined && rule.shape.test(rawMax.trim()) ? rawMax.trim() : undefined;
  if (min !== undefined && rule.fixed < min) {
    return min;
  }
  if (max !== undefined && rule.fixed > max) {
    return min ?? max;
  }
  return rule.fixed;
}

function tokenizeHints(field: FormFieldInfo): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const source of [field.name, field.label, field.placeholder]) {
    const split = source
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .toLowerCase();
    for (const match of split.matchAll(/[a-z]+/g)) {
      tokens.add(match[0]);
    }
  }
  return tokens;
}

function matchKeywordText(field: FormFieldInfo, sequence: number): CandidateText {
  const tokens = tokenizeHints(field);
  for (const rule of KEYWORD_RULES) {
    if (rule.keywords.some((keyword) => tokens.has(keyword))) {
      return rule.build(sequence);
    }
  }
  return { value: `CrashBuddy test ${String(sequence)}` };
}

function compilePattern(pattern: string | undefined): RegExp | undefined {
  if (pattern === undefined || pattern === '') {
    return undefined;
  }
  try {
    return new RegExp(`^(?:${pattern})$`);
  } catch {
    // Browsers ignore syntactically invalid HTML pattern attributes, so treat them as absent.
    return undefined;
  }
}

function applyTextConstraints(candidate: CandidateText, field: FormFieldInfo): FakeValue {
  let value = candidate.value;
  if (
    field.maxLength !== undefined &&
    Number.isInteger(field.maxLength) &&
    field.maxLength > 0 &&
    value.length > field.maxLength
  ) {
    if (candidate.mustFitMaxLength) {
      return { kind: 'skip', reason: 'too short a limit for a valid value' };
    }
    value = value.slice(0, field.maxLength);
  }
  const regex = compilePattern(field.pattern);
  if (regex !== undefined && !regex.test(value)) {
    return { kind: 'skip', reason: 'its pattern cannot be satisfied with fake data' };
  }
  return { kind: 'text', value };
}

function chooseTextCandidate(field: FormFieldInfo, sequence: number, type: string): CandidateText {
  switch (type) {
    case 'email':
      return { value: emailFor(sequence), mustFitMaxLength: true };
    case 'tel':
      return { value: telFor(sequence) };
    case 'url':
      return { value: urlFor(sequence), mustFitMaxLength: true };
    case 'number':
    case 'range':
      return { value: pickIntegerInRange(field.min, field.max) };
    case 'search':
      return { value: 'crashbuddy' };
    case 'color':
      return { value: '#3366cc' };
    default: {
      const fixedRule = FIXED_BY_TYPE.get(type);
      if (fixedRule !== undefined) {
        return { value: pickFixedWithBounds(fixedRule, field.min, field.max) };
      }
      if (field.tag === 'textarea') {
        return { value: messageFor(sequence) };
      }
      return matchKeywordText(field, sequence);
    }
  }
}

/**
 * Decides the deterministic fake value (or skip/check/option action) for a single form field.
 * Uses `sequence` so repeated submissions produce distinct values without randomness or I/O.
 */
export function fakeValueFor(field: FormFieldInfo, sequence: number): FakeValue {
  const type = field.type.trim().toLowerCase();
  const skipReason = SKIP_BY_TYPE.get(type);
  if (skipReason !== undefined) {
    return { kind: 'skip', reason: skipReason };
  }
  if (CHECK_TYPES.has(type)) {
    return { kind: 'check' };
  }
  if (field.tag === 'select') {
    const choice = (field.options ?? []).find((option) => option !== '');
    return choice !== undefined
      ? { kind: 'option', value: choice }
      : { kind: 'skip', reason: 'no choice to pick' };
  }
  const seq = normalizeSequence(sequence);
  return applyTextConstraints(chooseTextCandidate(field, seq, type), field);
}
