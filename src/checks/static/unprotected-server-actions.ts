import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { throwIfAborted } from '../../core/abort.js';
import { sanitizeForTerminal } from '../../core/terminal-text.js';
import { MAX_SOURCE_FILE_BYTES } from '../../discovery/fs-utils.js';
import { isIdent, isPunct, tokenize, type Token } from '../../discovery/js-tokenizer.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';

const CHECK_ID = 'auth/unprotected-server-actions';

const AUTH_CALL_IDENTIFIERS = new Set([
  'auth',
  'authenticate',
  'authorize',
  'assertAuth',
  'assertSession',
  'checkAuth',
  'cookies',
  'currentUser',
  'ensureAuth',
  'getAuth',
  'getAuthSession',
  'getCurrentUser',
  'getKindeServerSession',
  'getServerSession',
  'getSession',
  'getUser',
  'headers',
  'requireAdmin',
  'requireAuth',
  'requireRole',
  'requireSession',
  'requireUser',
  'validateRequest',
  'verifyJwt',
  'verifySession',
  'verifyToken',
]);

const CONTINUATION_PUNCTUATORS = new Set([
  '.', '(', '[', ',', '+', '-', '*', '/', '%', '?', ':', '=', '&', '|', '^', '<', '>',
]);

const STATEMENT_START_KEYWORDS = new Set([
  'export', 'import', 'const', 'let', 'var', 'function', 'class', 'type', 'interface', 'return',
]);

interface ParsedFunction {
  readonly name: string;
  readonly isAsync: boolean;
  readonly isExported: boolean;
  readonly isTopLevel: boolean;
  readonly hasOwnUseServerDirective: boolean;
  readonly hasDirectAuthCheck: boolean;
  readonly calledIdentifiers: ReadonlySet<string>;
}

interface UnprotectedActionFinding {
  readonly filePath: string;
  readonly functionName: string;
}

function unquoteStringToken(token: Token | undefined): string | undefined {
  if (token?.kind !== 'string' || token.value.length < 2) {
    return undefined;
  }
  const quote = token.value.charAt(0);
  if (token.value.charAt(token.value.length - 1) !== quote) {
    return undefined;
  }
  return token.value.slice(1, -1);
}

/** True when the token after a directive string terminates the statement (respecting ASI). */
function endsDirectiveStatement(next: Token | undefined): boolean {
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

function hasUseServerPrologue(tokens: readonly Token[], startIndex: number): boolean {
  let k = startIndex;
  while (k < tokens.length) {
    const token = tokens[k];
    if (token?.kind !== 'string') {
      return false;
    }
    const next = tokens[k + 1];
    if (!endsDirectiveStatement(next)) {
      return false;
    }
    if (unquoteStringToken(token) === 'use server') {
      return true;
    }
    k += isPunct(next, ';') ? 2 : 1;
  }
  return false;
}

function findMatchingDelim(
  tokens: readonly Token[],
  openIndex: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (isPunct(tokens[i], open)) {
      depth += 1;
    } else if (isPunct(tokens[i], close)) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

function findFunctionDeclBodyBrace(tokens: readonly Token[], afterCloseParen: number): number {
  if (isPunct(tokens[afterCloseParen], '{')) {
    return afterCloseParen;
  }
  if (!isPunct(tokens[afterCloseParen], ':')) {
    return -1;
  }

  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = afterCloseParen + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      return -1;
    }
    if (isPunct(token, '<')) {
      angleDepth += 1;
    } else if (isPunct(token, '>') && angleDepth > 0) {
      angleDepth -= 1;
    } else if (isPunct(token, '(')) {
      parenDepth += 1;
    } else if (isPunct(token, ')') && parenDepth > 0) {
      parenDepth -= 1;
    } else if (isPunct(token, '[')) {
      bracketDepth += 1;
    } else if (isPunct(token, ']') && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (angleDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      if (isPunct(token, ';') || isPunct(token, '=')) {
        return -1;
      }
      if (isPunct(token, '{')) {
        const closeIdx = findMatchingDelim(tokens, i, '{', '}');
        const afterTypeBrace = closeIdx >= 0 ? tokens[closeIdx + 1] : undefined;
        const looksLikeReturnTypeObject =
          isPunct(afterTypeBrace, '{') ||
          isPunct(afterTypeBrace, '|') ||
          isPunct(afterTypeBrace, '&');
        if (looksLikeReturnTypeObject && closeIdx >= 0) {
          i = closeIdx;
          continue;
        }
        return i;
      }
    }
  }

  return -1;
}

/**
 * Finds the index of the `=>` token for an arrow function whose parameter list begins
 * at `startIndex` (`(...) =>`, `<T>(...) =>`, or `ident =>`), or returns -1.
 */
function findArrowToken(tokens: readonly Token[], startIndex: number): number {
  let cursor = startIndex;

  if (isPunct(tokens[cursor], '<')) {
    const closeAngle = findMatchingDelim(tokens, cursor, '<', '>');
    if (closeAngle < 0) {
      return -1;
    }
    cursor = closeAngle + 1;
  }

  if (isPunct(tokens[cursor], '(')) {
    const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
    if (closeParen < 0) {
      return -1;
    }
    cursor = closeParen + 1;
    if (isPunct(tokens[cursor], ':')) {
      let angleDepth = 0;
      let parenDepth = 0;
      let braceDepth = 0;
      let bracketDepth = 0;
      for (let i = cursor + 1; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (token === undefined) {
          return -1;
        }
        if (isPunct(token, '<')) {
          angleDepth += 1;
        } else if (isPunct(token, '>') && angleDepth > 0) {
          angleDepth -= 1;
        } else if (isPunct(token, '(')) {
          parenDepth += 1;
        } else if (isPunct(token, ')') && parenDepth > 0) {
          parenDepth -= 1;
        } else if (isPunct(token, '{')) {
          braceDepth += 1;
        } else if (isPunct(token, '}') && braceDepth > 0) {
          braceDepth -= 1;
        } else if (isPunct(token, '[')) {
          bracketDepth += 1;
        } else if (isPunct(token, ']') && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
          if (isPunct(token, '=>')) {
            return i;
          }
          if (isPunct(token, ';') || isPunct(token, '=')) {
            return -1;
          }
        }
      }
      return -1;
    }
    return isPunct(tokens[cursor], '=>') ? cursor : -1;
  }

  if (tokens[cursor]?.kind === 'identifier' && isPunct(tokens[cursor + 1], '=>')) {
    return cursor + 1;
  }

  return -1;
}

/** Finds the exclusive end index of a concise arrow expression body (`=> expr`). */
function findExpressionBodyEnd(tokens: readonly Token[], exprStart: number): number {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = exprStart; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      return i;
    }
    if (isPunct(token, '(')) {
      parenDepth += 1;
    } else if (isPunct(token, ')')) {
      if (parenDepth === 0) {
        return i;
      }
      parenDepth -= 1;
    } else if (isPunct(token, '{')) {
      braceDepth += 1;
    } else if (isPunct(token, '}')) {
      if (braceDepth === 0) {
        return i;
      }
      braceDepth -= 1;
    } else if (isPunct(token, '[')) {
      bracketDepth += 1;
    } else if (isPunct(token, ']')) {
      if (bracketDepth === 0) {
        return i;
      }
      bracketDepth -= 1;
    } else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (isPunct(token, ';') || isPunct(token, ',')) {
        return i;
      }
      if (
        i > exprStart &&
        token.newlineBefore &&
        token.kind === 'identifier' &&
        STATEMENT_START_KEYWORDS.has(token.value)
      ) {
        return i;
      }
    }
  }

  return tokens.length;
}

/** Skips a TypeScript variable type annotation (`: ...`) safely respecting nested delimiters. */
function skipTypeAnnotationToEquals(tokens: readonly Token[], colonIndex: number): number {
  let angleDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;

  for (let i = colonIndex + 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined) {
      return i;
    }
    if (isPunct(token, '<')) {
      angleDepth += 1;
    } else if (isPunct(token, '>') && angleDepth > 0) {
      angleDepth -= 1;
    } else if (isPunct(token, '(')) {
      parenDepth += 1;
    } else if (isPunct(token, ')') && parenDepth > 0) {
      parenDepth -= 1;
    } else if (isPunct(token, '{')) {
      braceDepth += 1;
    } else if (isPunct(token, '}') && braceDepth > 0) {
      braceDepth -= 1;
    } else if (isPunct(token, '[')) {
      bracketDepth += 1;
    } else if (isPunct(token, ']') && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (angleDepth === 0 && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (isPunct(token, '=') || isPunct(token, ';')) {
        return i;
      }
    }
  }

  return tokens.length;
}

/** Returns true when `identIndex` is invoked as a call: `fn(...)`, `fn?.(...)`, or `fn<T>(...)`. */
function isCallInvocation(tokens: readonly Token[], identIndex: number, limit: number): boolean {
  const prev = tokens[identIndex - 1];
  if (isIdent(prev, 'function') || isIdent(prev, 'class')) {
    return false;
  }

  let cursor = identIndex + 1;
  if (cursor < limit && isPunct(tokens[cursor], '?') && isPunct(tokens[cursor + 1], '.')) {
    cursor += 2;
  }
  if (cursor < limit && isPunct(tokens[cursor], '<')) {
    const closeAngle = findMatchingDelim(tokens, cursor, '<', '>');
    if (closeAngle < 0 || closeAngle >= limit) {
      return false;
    }
    cursor = closeAngle + 1;
  }
  return cursor < limit && isPunct(tokens[cursor], '(');
}

/** True when `.auth` is invoked directly (`obj.auth(...)`) or has a method invoked on it (`supabase.auth.getUser()`). */
function isDotAuthInvocation(tokens: readonly Token[], authIndex: number, limit: number): boolean {
  if (isCallInvocation(tokens, authIndex, limit)) {
    return true;
  }

  let cursor = authIndex + 1;
  if (cursor < limit && isPunct(tokens[cursor], '?') && isPunct(tokens[cursor + 1], '.')) {
    cursor += 2;
  } else if (cursor < limit && isPunct(tokens[cursor], '.')) {
    cursor += 1;
  } else {
    return false;
  }

  return (
    cursor < limit &&
    tokens[cursor]?.kind === 'identifier' &&
    isCallInvocation(tokens, cursor, limit)
  );
}

/**
 * Skips over an inner named `function foo(...) { ... }` or `const foo = (...) => { ... }`
 * declaration inside a function body so an uncalled nested helper cannot falsely mark the
 * outer function as authenticated.
 */
function findNestedNamedFunctionEnd(
  tokens: readonly Token[],
  index: number,
  bodyEnd: number,
): number {
  const token = tokens[index];
  if (isIdent(token, 'function') && !isPunct(tokens[index - 1], '.')) {
    let cursor = isPunct(tokens[index + 1], '*') ? index + 2 : index + 1;
    if (tokens[cursor]?.kind !== 'identifier') {
      return -1;
    }
    cursor += 1;
    if (isPunct(tokens[cursor], '<')) {
      const closeAngle = findMatchingDelim(tokens, cursor, '<', '>');
      if (closeAngle < 0 || closeAngle >= bodyEnd) {
        return -1;
      }
      cursor = closeAngle + 1;
    }
    if (!isPunct(tokens[cursor], '(')) {
      return -1;
    }
    const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
    if (closeParen < 0 || closeParen >= bodyEnd) {
      return -1;
    }
    const bodyOpen = findFunctionDeclBodyBrace(tokens, closeParen + 1);
    if (bodyOpen < 0 || bodyOpen >= bodyEnd) {
      return -1;
    }
    const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
    return bodyClose >= 0 && bodyClose < bodyEnd ? bodyClose : -1;
  }

  if (
    (isIdent(token, 'const') || isIdent(token, 'let') || isIdent(token, 'var')) &&
    !isPunct(tokens[index - 1], '.') &&
    tokens[index + 1]?.kind === 'identifier'
  ) {
    let eqIdx = index + 2;
    if (isPunct(tokens[eqIdx], ':')) {
      eqIdx = skipTypeAnnotationToEquals(tokens, eqIdx);
    }
    if (!isPunct(tokens[eqIdx], '=')) {
      return -1;
    }
    let rhs = eqIdx + 1;
    if (isIdent(tokens[rhs], 'async')) {
      rhs += 1;
    }
    if (isIdent(tokens[rhs], 'function')) {
      let cursor = isPunct(tokens[rhs + 1], '*') ? rhs + 2 : rhs + 1;
      if (tokens[cursor]?.kind === 'identifier') {
        cursor += 1;
      }
      if (isPunct(tokens[cursor], '(')) {
        const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
        if (closeParen >= 0 && closeParen < bodyEnd) {
          const bodyOpen = findFunctionDeclBodyBrace(tokens, closeParen + 1);
          if (bodyOpen >= 0 && bodyOpen < bodyEnd) {
            const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
            return bodyClose >= 0 && bodyClose < bodyEnd ? bodyClose : -1;
          }
        }
      }
      return -1;
    }
    if (isPunct(tokens[rhs], '(') || isPunct(tokens[rhs], '<') || tokens[rhs]?.kind === 'identifier') {
      const arrowIdx = findArrowToken(tokens, rhs);
      if (arrowIdx >= 0 && arrowIdx < bodyEnd) {
        if (isPunct(tokens[arrowIdx + 1], '{')) {
          const bodyClose = findMatchingDelim(tokens, arrowIdx + 1, '{', '}');
          return bodyClose >= 0 && bodyClose < bodyEnd ? bodyClose : -1;
        }
        return Math.min(bodyEnd - 1, findExpressionBodyEnd(tokens, arrowIdx + 1));
      }
    }
  }

  return -1;
}

function analyzeBodyTokens(
  tokens: readonly Token[],
  bodyStart: number,
  bodyEnd: number,
): { readonly hasDirectAuthCheck: boolean; readonly calledIdentifiers: ReadonlySet<string> } {
  let hasDirectAuthCheck = false;
  const calledIdentifiers = new Set<string>();

  for (let i = bodyStart; i < bodyEnd; i += 1) {
    const nestedEnd = findNestedNamedFunctionEnd(tokens, i, bodyEnd);
    if (nestedEnd >= 0) {
      i = nestedEnd;
      continue;
    }

    const token = tokens[i];
    const prev = tokens[i - 1];

    if (token?.kind === 'identifier') {
      if (isCallInvocation(tokens, i, bodyEnd)) {
        calledIdentifiers.add(token.value);
        if (AUTH_CALL_IDENTIFIERS.has(token.value)) {
          hasDirectAuthCheck = true;
        }
      }
      if (isPunct(prev, '.') && token.value === 'auth' && isDotAuthInvocation(tokens, i, bodyEnd)) {
        hasDirectAuthCheck = true;
      }
    }
  }

  return { hasDirectAuthCheck, calledIdentifiers };
}

function collectNamedReExports(
  tokens: readonly Token[],
  startIndex: number,
  exported: Set<string>,
): void {
  let segment: Token[] = [];
  const flush = (): void => {
    const isType = segment.length > 1 && isIdent(segment[0], 'type') && !isIdent(segment[1], 'as');
    if (!isType && segment[0]?.kind === 'identifier') {
      exported.add(segment[0].value);
    }
    segment = [];
  };

  for (let i = startIndex; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === undefined || isPunct(token, '}')) {
      break;
    }
    if (isPunct(token, ',')) {
      flush();
    } else {
      segment.push(token);
    }
  }
  flush();
}

function parseModuleFunctions(source: string): {
  readonly hasModuleUseServer: boolean;
  readonly functions: readonly ParsedFunction[];
} {
  const tokens = tokenize(source);
  const hasModuleUseServer = hasUseServerPrologue(tokens, 0);
  const functions: ParsedFunction[] = [];
  const reExportedLocalNames = new Set<string>();
  let braceDepth = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (isPunct(token, '{')) {
      braceDepth += 1;
      continue;
    }
    if (isPunct(token, '}')) {
      braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }

    if (braceDepth === 0 && isIdent(token, 'export') && !isPunct(tokens[i - 1], '.')) {
      if (isPunct(tokens[i + 1], '{')) {
        collectNamedReExports(tokens, i + 2, reExportedLocalNames);
      } else if (isIdent(tokens[i + 1], 'default')) {
        const defaultTarget = tokens[i + 2];
        if (
          defaultTarget?.kind === 'identifier' &&
          !isIdent(defaultTarget, 'async') &&
          !isIdent(defaultTarget, 'function') &&
          !isIdent(defaultTarget, 'class')
        ) {
          reExportedLocalNames.add(defaultTarget.value);
        } else if (isIdent(defaultTarget, 'async') && !isIdent(tokens[i + 3], 'function')) {
          // Handle `export default async () => { ... }` and concise arrows.
          const arrowIdx = findArrowToken(tokens, i + 3);
          if (arrowIdx >= 0) {
            if (isPunct(tokens[arrowIdx + 1], '{')) {
              const bodyOpen = arrowIdx + 1;
              const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
              if (bodyClose >= 0) {
                const analysis = analyzeBodyTokens(tokens, bodyOpen + 1, bodyClose);
                functions.push({
                  name: 'default',
                  isAsync: true,
                  isExported: true,
                  isTopLevel: true,
                  hasOwnUseServerDirective: hasUseServerPrologue(tokens, bodyOpen + 1),
                  ...analysis,
                });
              }
            } else {
              const exprEnd = findExpressionBodyEnd(tokens, arrowIdx + 1);
              const analysis = analyzeBodyTokens(tokens, arrowIdx + 1, exprEnd);
              functions.push({
                name: 'default',
                isAsync: true,
                isExported: true,
                isTopLevel: true,
                hasOwnUseServerDirective: false,
                ...analysis,
              });
            }
          }
        }
      }
    }

    const isFunctionHead = isIdent(token, 'function') && !isPunct(tokens[i - 1], '.');
    if (isFunctionHead) {
      const prev1 = tokens[i - 1];
      const prev2 = tokens[i - 2];
      const prev3 = tokens[i - 3];
      const isAsync = isIdent(prev1, 'async');
      // Avoid double-registering `const fn = async function inner() {}` (handled by the var branch).
      if (isPunct(prev1, '=') || (isAsync && isPunct(prev2, '='))) {
        continue;
      }
      const isExported =
        braceDepth === 0 &&
        (isIdent(prev1, 'export') ||
          (isAsync && isIdent(prev2, 'export')) ||
          (isIdent(prev1, 'default') && isIdent(prev2, 'export')) ||
          (isAsync && isIdent(prev2, 'default') && isIdent(prev3, 'export')));

      let cursor = isPunct(tokens[i + 1], '*') ? i + 2 : i + 1;
      const nameToken = tokens[cursor];
      const name = nameToken?.kind === 'identifier' ? nameToken.value : 'default';
      if (nameToken?.kind === 'identifier') {
        cursor += 1;
      }
      if (isPunct(tokens[cursor], '<')) {
        const angleClose = findMatchingDelim(tokens, cursor, '<', '>');
        if (angleClose >= 0) {
          cursor = angleClose + 1;
        }
      }
      if (!isPunct(tokens[cursor], '(')) {
        continue;
      }
      const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
      if (closeParen < 0) {
        continue;
      }
      const bodyOpen = findFunctionDeclBodyBrace(tokens, closeParen + 1);
      if (bodyOpen < 0) {
        continue;
      }
      const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
      if (bodyClose < 0) {
        continue;
      }

      const analysis = analyzeBodyTokens(tokens, bodyOpen + 1, bodyClose);
      functions.push({
        name,
        isAsync,
        isExported,
        isTopLevel: braceDepth === 0,
        hasOwnUseServerDirective: hasUseServerPrologue(tokens, bodyOpen + 1),
        ...analysis,
      });
      continue;
    }

    const isVarKeyword =
      (isIdent(token, 'const') || isIdent(token, 'let') || isIdent(token, 'var')) &&
      !isPunct(tokens[i - 1], '.');
    if (isVarKeyword) {
      const isExported = braceDepth === 0 && isIdent(tokens[i - 1], 'export');
      const nameToken = tokens[i + 1];
      if (nameToken?.kind !== 'identifier') {
        continue;
      }
      let eqIdx = i + 2;
      if (isPunct(tokens[eqIdx], ':')) {
        eqIdx = skipTypeAnnotationToEquals(tokens, eqIdx);
      }
      if (!isPunct(tokens[eqIdx], '=')) {
        continue;
      }

      let rhs = eqIdx + 1;
      const isAsync = isIdent(tokens[rhs], 'async');
      if (isAsync) {
        rhs += 1;
      }

      if (isIdent(tokens[rhs], 'function')) {
        let cursor = isPunct(tokens[rhs + 1], '*') ? rhs + 2 : rhs + 1;
        if (tokens[cursor]?.kind === 'identifier') {
          cursor += 1;
        }
        if (isPunct(tokens[cursor], '<')) {
          const angleClose = findMatchingDelim(tokens, cursor, '<', '>');
          if (angleClose >= 0) {
            cursor = angleClose + 1;
          }
        }
        if (!isPunct(tokens[cursor], '(')) {
          continue;
        }
        const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
        if (closeParen < 0) {
          continue;
        }
        const bodyOpen = findFunctionDeclBodyBrace(tokens, closeParen + 1);
        if (bodyOpen < 0) {
          continue;
        }
        const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
        if (bodyClose < 0) {
          continue;
        }
        const analysis = analyzeBodyTokens(tokens, bodyOpen + 1, bodyClose);
        functions.push({
          name: nameToken.value,
          isAsync,
          isExported,
          isTopLevel: braceDepth === 0,
          hasOwnUseServerDirective: hasUseServerPrologue(tokens, bodyOpen + 1),
          ...analysis,
        });
        continue;
      }

      if (
        isPunct(tokens[rhs], '(') ||
        isPunct(tokens[rhs], '<') ||
        tokens[rhs]?.kind === 'identifier'
      ) {
        const arrowIdx = findArrowToken(tokens, rhs);
        if (arrowIdx < 0) {
          continue;
        }
        if (isPunct(tokens[arrowIdx + 1], '{')) {
          const bodyOpen = arrowIdx + 1;
          const bodyClose = findMatchingDelim(tokens, bodyOpen, '{', '}');
          if (bodyClose < 0) {
            continue;
          }
          const analysis = analyzeBodyTokens(tokens, bodyOpen + 1, bodyClose);
          functions.push({
            name: nameToken.value,
            isAsync,
            isExported,
            isTopLevel: braceDepth === 0,
            hasOwnUseServerDirective: hasUseServerPrologue(tokens, bodyOpen + 1),
            ...analysis,
          });
        } else {
          const exprEnd = findExpressionBodyEnd(tokens, arrowIdx + 1);
          const analysis = analyzeBodyTokens(tokens, arrowIdx + 1, exprEnd);
          functions.push({
            name: nameToken.value,
            isAsync,
            isExported,
            isTopLevel: braceDepth === 0,
            hasOwnUseServerDirective: false,
            ...analysis,
          });
        }
      }
    }
  }

  const normalized = functions.map((fn) =>
    !fn.isExported && fn.isTopLevel && reExportedLocalNames.has(fn.name)
      ? { ...fn, isExported: true }
      : fn,
  );

  return { hasModuleUseServer, functions: normalized };
}

function isProtectedFunction(
  fn: ParsedFunction,
  byName: ReadonlyMap<string, ParsedFunction>,
  visited: Set<string>,
): boolean {
  if (fn.hasDirectAuthCheck) {
    return true;
  }
  if (visited.has(fn.name)) {
    return false;
  }
  visited.add(fn.name);

  for (const calledName of fn.calledIdentifiers) {
    const helper = byName.get(calledName);
    if (helper !== undefined && isProtectedFunction(helper, byName, visited)) {
      return true;
    }
  }

  return false;
}

/** Inspects Server Action files for exported async actions missing session/auth verification. */
export const unprotectedServerActionsCheck: CheckPlugin = {
  id: CHECK_ID,
  name: 'Unprotected Server Actions',
  category: 'auth',
  requiresServer: false,
  async run(ctx: CheckContext): Promise<CheckResult> {
    const startedAt = performance.now();
    const files = ctx.discovery.serverActionFiles;

    if (files.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: 'No Server Action files discovered.',
        evidence: 'Zero files with a "use server" directive were found.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const findings: UnprotectedActionFinding[] = [];
    const readErrors: string[] = [];
    const inspectedFiles: string[] = [];
    const oversizedFiles: string[] = [];

    for (const relPath of files) {
      throwIfAborted(ctx.signal);
      const fullPath = join(ctx.discovery.rootDir, relPath);
      let source: string;
      try {
        const fileStats = await stat(fullPath);
        if (fileStats.size > MAX_SOURCE_FILE_BYTES) {
          oversizedFiles.push(relPath);
          continue;
        }
        source = await readFile(fullPath, 'utf8');
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : String(error);
        readErrors.push(`${sanitizeForTerminal(relPath)}: ${sanitizeForTerminal(detail)}`);
        continue;
      }
      inspectedFiles.push(relPath);

      const parsed = parseModuleFunctions(source);
      const byName = new Map<string, ParsedFunction>();
      // Prefer top-level helper definitions so nested component functions never shadow them.
      for (const fn of parsed.functions) {
        if (!byName.has(fn.name) || fn.isTopLevel) {
          byName.set(fn.name, fn);
        }
      }

      for (const fn of parsed.functions) {
        if (!fn.isAsync) {
          continue;
        }
        const isAction =
          fn.hasOwnUseServerDirective || (parsed.hasModuleUseServer && fn.isExported);
        if (!isAction) {
          continue;
        }

        if (!isProtectedFunction(fn, byName, new Set())) {
          findings.push({ filePath: relPath, functionName: fn.name });
        }
      }
    }

    if (findings.length > 0) {
      const affectedFiles = Array.from(
        new Set(findings.map((finding) => sanitizeForTerminal(finding.filePath))),
      );
      const evidenceParts = findings.map(
        (finding) =>
          `${sanitizeForTerminal(finding.filePath)}: ${sanitizeForTerminal(finding.functionName)}()`,
      );
      if (readErrors.length > 0) {
        evidenceParts.push(`Unreadable files: ${readErrors.join(', ')}`);
      }

      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Found ${findings.length} Server Action(s) without recognizable auth or session checks.`,
        evidence: evidenceParts.join('; '),
        affectedTarget: affectedFiles.join(', '),
        fixHint:
          'Verify the caller session and role (e.g., auth(), getServerSession(), cookies(), or supabase.auth.getUser()) at the start of every Server Action.',
        durationMs: elapsedMs(startedAt),
      };
    }

    if (readErrors.length > 0) {
      return {
        id: CHECK_ID,
        passed: false,
        severity: 'high',
        summary: `Failed to read ${readErrors.length} Server Action file(s) during analysis.`,
        evidence: readErrors.join('; '),
        fixHint: 'Verify file permissions and ensure discovered Server Action files remain readable.',
        durationMs: elapsedMs(startedAt),
      };
    }

    const oversizedNote =
      oversizedFiles.length > 0
        ? ` NOT scanned (over 1 MB): ${oversizedFiles.map(sanitizeForTerminal).join(', ')}.`
        : '';

    if (inspectedFiles.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary:
          oversizedFiles.length > 0
            ? `No Server Action file could be scanned: ${oversizedFiles.length} file(s) are over 1 MB.`
            : 'No Server Action files discovered.',
        evidence:
          oversizedFiles.length > 0
            ? oversizedNote.trim()
            : 'Zero files with a "use server" directive were found.',
        durationMs: elapsedMs(startedAt),
      };
    }

    return {
      id: CHECK_ID,
      passed: true,
      severity: 'info',
      summary: `All ${inspectedFiles.length} Server Action file(s) appear to check auth/session state.`,
      evidence: `Inspected ${inspectedFiles.map(sanitizeForTerminal).join(', ')}.${oversizedNote}`,
      durationMs: elapsedMs(startedAt),
    };
  },
};
