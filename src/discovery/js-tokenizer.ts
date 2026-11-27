export type TokenKind = 'identifier' | 'string' | 'template' | 'punctuator' | 'number' | 'regex';

export interface Token {
  readonly kind: TokenKind;
  /** Raw source text. Template literals are reported as a single '`' token. */
  readonly value: string;
  /** True when a line terminator appears between this token and the previous one. */
  readonly newlineBefore: boolean;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);

const IDENT_START_RE = /[A-Za-z_$\u0080-\uFFFF]/;
const IDENT_PART_RE = /[\w$\u0080-\uFFFF]/;
const DIGIT_RE = /[0-9]/;
const NUMBER_PART_RE = /[\w.]/;
const WHITESPACE_RE = /\s/;

function isLineTerminator(ch: string): boolean {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

/**
 * Minimal, error-tolerant JavaScript/TypeScript tokenizer. It drops comments and
 * the bodies of strings, templates, and regex literals so that code-looking text
 * inside them can never be mistaken for real exports or directives.
 */
export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const braceStack: Array<'brace' | 'template'> = [];
  const length = source.length;
  let i = 0;
  let newlineBefore = false;

  const push = (kind: TokenKind, value: string): void => {
    tokens.push({ kind, value, newlineBefore });
    newlineBefore = false;
  };

  const regexAllowed = (): boolean => {
    const prev = tokens[tokens.length - 1];
    if (prev === undefined) {
      return true;
    }
    if (prev.kind === 'identifier') {
      return REGEX_PRECEDING_KEYWORDS.has(prev.value);
    }
    if (prev.kind === 'punctuator') {
      return prev.value !== ')' && prev.value !== ']' && prev.value !== '}';
    }
    return false;
  };

  /** Scans template text until the closing backtick or the next `${`. */
  const scanTemplateText = (): void => {
    while (i < length) {
      const ch = source.charAt(i);
      if (ch === '\\') {
        i += 2;
      } else if (ch === '`') {
        i += 1;
        return;
      } else if (ch === '$' && source.charAt(i + 1) === '{') {
        i += 2;
        braceStack.push('template');
        return;
      } else {
        i += 1;
      }
    }
  };

  if (source.startsWith('#!')) {
    while (i < length && !isLineTerminator(source.charAt(i))) {
      i += 1;
    }
  }

  while (i < length) {
    const ch = source.charAt(i);
    const nextCh = source.charAt(i + 1);

    if (isLineTerminator(ch)) {
      newlineBefore = true;
      i += 1;
    } else if (WHITESPACE_RE.test(ch)) {
      i += 1;
    } else if (ch === '/' && nextCh === '/') {
      while (i < length && !isLineTerminator(source.charAt(i))) {
        i += 1;
      }
    } else if (ch === '/' && nextCh === '*') {
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? length : end + 2;
      if (/[\n\r\u2028\u2029]/.test(source.slice(i, stop))) {
        newlineBefore = true;
      }
      i = stop;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < length) {
        const c = source.charAt(j);
        if (c === '\\') {
          j += 2;
        } else if (c === ch) {
          j += 1;
          break;
        } else if (isLineTerminator(c)) {
          break;
        } else {
          j += 1;
        }
      }
      push('string', source.slice(i, Math.min(j, length)));
      i = j;
    } else if (ch === '`') {
      push('template', '`');
      i += 1;
      scanTemplateText();
    } else if (ch === '{') {
      braceStack.push('brace');
      push('punctuator', '{');
      i += 1;
    } else if (ch === '}') {
      const top = braceStack.pop();
      i += 1;
      if (top === 'template') {
        scanTemplateText();
      } else {
        push('punctuator', '}');
      }
    } else if (ch === '/' && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < length) {
        const c = source.charAt(j);
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (isLineTerminator(c)) {
          break;
        }
        j += 1;
        if (inClass) {
          inClass = c !== ']';
        } else if (c === '[') {
          inClass = true;
        } else if (c === '/') {
          while (j < length && IDENT_PART_RE.test(source.charAt(j))) {
            j += 1;
          }
          break;
        }
      }
      push('regex', source.slice(i, Math.min(j, length)));
      i = j;
    } else if (IDENT_START_RE.test(ch)) {
      let j = i + 1;
      while (j < length && IDENT_PART_RE.test(source.charAt(j))) {
        j += 1;
      }
      push('identifier', source.slice(i, j));
      i = j;
    } else if (DIGIT_RE.test(ch)) {
      let j = i + 1;
      while (j < length && NUMBER_PART_RE.test(source.charAt(j))) {
        j += 1;
      }
      push('number', source.slice(i, j));
      i = j;
    } else if (ch === '=' && nextCh === '>') {
      push('punctuator', '=>');
      i += 2;
    } else {
      push('punctuator', ch);
      i += 1;
    }
  }

  return tokens;
}

/** Returns true when a token is the given punctuator. */
export function isPunct(token: Token | undefined, value: string): boolean {
  return token?.kind === 'punctuator' && token.value === value;
}

/** Returns true when a token is the given identifier or keyword. */
export function isIdent(token: Token | undefined, value?: string): boolean {
  return token?.kind === 'identifier' && (value === undefined || token.value === value);
}
