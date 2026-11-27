import { HTTP_METHODS, type HttpMethod } from '../types/discovery.js';
import { isIdent, isPunct, tokenize, type Token } from './js-tokenizer.js';

const CONTROL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);

const CONTINUATION_PUNCTUATORS = new Set([
  '.', '(', '[', ',', '+', '-', '*', '/', '%', '?', ':', '=', '&', '|', '^', '<', '>',
]);

const STATEMENT_START_KEYWORDS = new Set([
  'export', 'import', 'const', 'let', 'var', 'function', 'class', 'type', 'interface',
]);

const OPENERS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);

function stringLiteralText(token: Token): string | undefined {
  const raw = token.value;
  const quote = raw.charAt(0);
  if (raw.length < 2 || raw.charAt(raw.length - 1) !== quote) {
    return undefined;
  }
  return raw.slice(1, -1);
}

/** True when the token after a string literal ends the expression statement (incl. ASI). */
function endsStatement(next: Token | undefined): boolean {
  if (next === undefined || isPunct(next, ';') || isPunct(next, '}')) {
    return true;
  }
  if (!next.newlineBefore || next.kind === 'template') {
    return false;
  }
  if (next.kind === 'punctuator' && CONTINUATION_PUNCTUATORS.has(next.value)) {
    return false;
  }
  return !isIdent(next, 'in') && !isIdent(next, 'instanceof');
}

/** Finds the index of the opening token matching the closing token at closeIndex. */
function findMatchingOpen(tokens: readonly Token[], closeIndex: number): number {
  const close = tokens[closeIndex]?.value;
  const open = close === ')' ? '(' : close === ']' ? '[' : close === '>' ? '<' : '{';
  let depth = 0;
  for (let k = closeIndex; k >= 0; k -= 1) {
    const token = tokens[k];
    if (isPunct(token, close ?? '')) {
      depth += 1;
    } else if (isPunct(token, open)) {
      depth -= 1;
      if (depth === 0) {
        return k;
      }
    }
  }
  return -1;
}

/** True when the token before an opening '(' marks a parameter list rather than a control clause. */
function isParameterListClose(tokens: readonly Token[], closeParenIndex: number): boolean {
  const openIndex = findMatchingOpen(tokens, closeParenIndex);
  if (openIndex < 0) {
    return false;
  }
  const beforeOpen = tokens[openIndex - 1];
  return !(beforeOpen?.kind === 'identifier' && CONTROL_KEYWORDS.has(beforeOpen.value));
}

/**
 * Walks backwards over a TypeScript return type annotation (e.g. `): Promise<void> {`)
 * and returns the index of the ')' that precedes it, or -1.
 */
function skipReturnType(tokens: readonly Token[], beforeBraceIndex: number): number {
  let depth = 0;
  for (let k = beforeBraceIndex; k >= 0; k -= 1) {
    const token = tokens[k];
    if (token === undefined) {
      return -1;
    }
    if (token.kind === 'punctuator') {
      if (token.value === '>' || CLOSERS.has(token.value)) {
        depth += 1;
      } else if (token.value === '<' || token.value in OPENERS) {
        if (depth === 0) {
          return -1;
        }
        depth -= 1;
      } else if (depth === 0 && token.value === ':') {
        return isPunct(tokens[k - 1], ')') ? k - 1 : -1;
      } else if (depth === 0 && (token.value === ';' || token.value === '=')) {
        return -1;
      }
    }
  }
  return -1;
}

/** True when the '{' at braceIndex opens a function or method body. */
function isFunctionBodyBrace(tokens: readonly Token[], braceIndex: number): boolean {
  const prev = tokens[braceIndex - 1];
  if (isPunct(prev, '=>')) {
    return true;
  }
  if (isPunct(prev, ')')) {
    return isParameterListClose(tokens, braceIndex - 1);
  }
  const parenIndex = skipReturnType(tokens, braceIndex - 1);
  return parenIndex >= 0 && isParameterListClose(tokens, parenIndex);
}

function isPrologueStart(tokens: readonly Token[], index: number): boolean {
  if (index === 0) {
    return true;
  }
  return isPunct(tokens[index - 1], '{') && isFunctionBodyBrace(tokens, index - 1);
}

function prologueContains(tokens: readonly Token[], start: number, directive: string): boolean {
  let k = start;
  for (;;) {
    const token = tokens[k];
    if (token?.kind !== 'string') {
      return false;
    }
    const next = tokens[k + 1];
    if (!endsStatement(next)) {
      return false;
    }
    if (stringLiteralText(token) === directive) {
      return true;
    }
    k += isPunct(next, ';') ? 2 : 1;
  }
}

/**
 * Returns true when the source has a 'use server' directive in a real directive
 * prologue: the top of the module or the top of a function body. Strings in
 * templates, comments, expressions, or later statements are ignored.
 */
export function hasUseServerDirective(source: string): boolean {
  const tokens = tokenize(source);
  for (let k = 0; k < tokens.length; k += 1) {
    if (tokens[k]?.kind === 'string' && isPrologueStart(tokens, k)) {
      if (prologueContains(tokens, k, 'use server')) {
        return true;
      }
    }
  }
  return false;
}

function exportedNameOf(token: Token | undefined): string | undefined {
  if (token === undefined) {
    return undefined;
  }
  if (token.kind === 'identifier') {
    return token.value;
  }
  return token.kind === 'string' ? stringLiteralText(token) : undefined;
}

/** Parses `export { a, b as c, type d }` specifiers starting after the '{'. */
function collectExportSpecifiers(tokens: readonly Token[], start: number, names: Set<string>): void {
  let specifier: Token[] = [];
  const flush = (): void => {
    const isTypeOnly =
      specifier.length > 1 && isIdent(specifier[0], 'type') && !isIdent(specifier[1], 'as');
    if (!isTypeOnly && specifier.length > 0) {
      const asIndex = specifier.findIndex((token) => isIdent(token, 'as'));
      const name = exportedNameOf(asIndex >= 0 ? specifier[asIndex + 1] : specifier[0]);
      if (name !== undefined) {
        names.add(name);
      }
    }
    specifier = [];
  };

  for (let k = start; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token === undefined || isPunct(token, '}')) {
      break;
    }
    if (isPunct(token, ',')) {
      flush();
    } else {
      specifier.push(token);
    }
  }
  flush();
}

/** Skips a default value (`= expr`) inside a destructuring pattern. */
function skipPatternDefault(tokens: readonly Token[], start: number): number {
  if (!isPunct(tokens[start], '=')) {
    return start;
  }
  let depth = 0;
  for (let k = start + 1; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token?.kind === 'punctuator') {
      if (token.value in OPENERS) {
        depth += 1;
      } else if (CLOSERS.has(token.value)) {
        if (depth === 0) {
          return k;
        }
        depth -= 1;
      } else if (depth === 0 && token.value === ',') {
        return k;
      }
    }
  }
  return tokens.length;
}

/** Collects binding names from an object/array destructuring pattern; returns the index after it. */
function collectPatternBindings(tokens: readonly Token[], start: number, names: Set<string>): number {
  const opener = tokens[start]?.value ?? '{';
  const closer = OPENERS[opener] ?? '}';
  let k = start + 1;

  while (k < tokens.length) {
    const token = tokens[k];
    if (token === undefined || isPunct(token, closer)) {
      return k + 1;
    }
    if (isPunct(token, ',') || isPunct(token, '.')) {
      k += 1;
      continue;
    }

    if (opener === '{' && token.kind !== 'punctuator' && isPunct(tokens[k + 1], ':')) {
      k += 2;
    }

    const target = tokens[k];
    if (isPunct(target, '{') || isPunct(target, '[')) {
      k = collectPatternBindings(tokens, k, names);
    } else if (target?.kind === 'identifier') {
      names.add(target.value);
      k += 1;
    } else {
      k += 1;
      continue;
    }
    k = skipPatternDefault(tokens, k);
  }
  return k;
}

/** Skips a declarator's type annotation and initializer; returns the index of the next token. */
function skipDeclaratorRest(tokens: readonly Token[], start: number): { next: number; more: boolean } {
  let k = start;
  if (isPunct(tokens[k], ':')) {
    let angle = 0;
    let depth = 0;
    for (k += 1; k < tokens.length; k += 1) {
      const token = tokens[k];
      if (isPunct(token, '<')) {
        angle += 1;
      } else if (isPunct(token, '>') && angle > 0) {
        angle -= 1;
      } else if (token?.kind === 'punctuator' && token.value in OPENERS) {
        depth += 1;
      } else if (token?.kind === 'punctuator' && CLOSERS.has(token.value) && depth > 0) {
        depth -= 1;
      } else if (angle === 0 && depth === 0 && (isPunct(token, '=') || isPunct(token, ',') || isPunct(token, ';'))) {
        break;
      }
    }
  }

  let depth = 0;
  for (; k < tokens.length; k += 1) {
    const token = tokens[k];
    if (token === undefined) {
      break;
    }
    if (token.kind === 'punctuator' && token.value in OPENERS) {
      depth += 1;
    } else if (token.kind === 'punctuator' && CLOSERS.has(token.value)) {
      if (depth === 0) {
        return { next: k, more: false };
      }
      depth -= 1;
    } else if (depth === 0 && isPunct(token, ';')) {
      return { next: k, more: false };
    } else if (depth === 0 && isPunct(token, ',')) {
      return { next: k + 1, more: true };
    } else if (
      depth === 0 &&
      token.newlineBefore &&
      token.kind === 'identifier' &&
      STATEMENT_START_KEYWORDS.has(token.value)
    ) {
      return { next: k, more: false };
    }
  }
  return { next: k, more: false };
}

/** Collects names bound by `export const a = 1, { b, c } = obj, [d] = arr`. */
function collectDeclarationBindings(tokens: readonly Token[], start: number, names: Set<string>): void {
  let k = start;
  for (;;) {
    const token = tokens[k];
    if (isPunct(token, '{') || isPunct(token, '[')) {
      k = collectPatternBindings(tokens, k, names);
    } else if (token?.kind === 'identifier') {
      names.add(token.value);
      k += 1;
    } else {
      return;
    }
    const rest = skipDeclaratorRest(tokens, k);
    if (!rest.more) {
      return;
    }
    k = rest.next;
  }
}

/** Collects every value name exported from a module (ignores `export *` and type-only exports). */
export function collectExportedNames(source: string): Set<string> {
  const tokens = tokenize(source);
  const names = new Set<string>();

  for (let k = 0; k < tokens.length; k += 1) {
    if (!isIdent(tokens[k], 'export') || isPunct(tokens[k - 1], '.')) {
      continue;
    }
    let next = k + 1;
    if (isIdent(tokens[next], 'async')) {
      next += 1;
    }
    const head = tokens[next];

    if (isIdent(head, 'function')) {
      const nameIndex = isPunct(tokens[next + 1], '*') ? next + 2 : next + 1;
      const name = tokens[nameIndex];
      if (name?.kind === 'identifier') {
        names.add(name.value);
      }
    } else if (isIdent(head, 'const') || isIdent(head, 'let') || isIdent(head, 'var')) {
      collectDeclarationBindings(tokens, next + 1, names);
    } else if (isPunct(head, '{')) {
      collectExportSpecifiers(tokens, next + 1, names);
    }
  }

  return names;
}

/** Extracts exported HTTP method names from an App Router route handler file. */
export function extractRouteMethods(source: string): HttpMethod[] {
  const exported = collectExportedNames(source);
  return HTTP_METHODS.filter((method) => exported.has(method));
}
