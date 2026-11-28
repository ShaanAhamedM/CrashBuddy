import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIdent, isPunct, tokenize, type Token } from '../../discovery/js-tokenizer.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../../types/check.js';
import { elapsedMs } from '../http-probe.js';

const CHECK_ID = 'auth/unprotected-server-actions';

const AUTH_CALL_IDENTIFIERS = new Set([
  'auth',
  'getSession',
  'getServerSession',
  'currentUser',
  'cookies',
  'headers',
  'verifySession',
  'requireAuth',
  'requireAdmin',
  'requireUser',
  'validateRequest',
  'verifyToken',
  'checkAuth',
  'ensureAuth',
  'getUser',
]);

interface ParsedFunction {
  readonly name: string;
  readonly isAsync: boolean;
  readonly isExported: boolean;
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

function hasUseServerPrologue(tokens: readonly Token[], startIndex: number): boolean {
  let k = startIndex;
  while (k < tokens.length) {
    const token = tokens[k];
    if (token?.kind !== 'string') {
      return false;
    }
    const next = tokens[k + 1];
    const endsStmt =
      next === undefined || isPunct(next, ';') || isPunct(next, '}') || next.newlineBefore;
    if (!endsStmt) {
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

function findArrowBodyBrace(tokens: readonly Token[], startIndex: number): number {
  let angleDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  for (let i = startIndex; i < tokens.length; i += 1) {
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
    } else if (angleDepth === 0 && parenDepth === 0 && braceDepth === 0) {
      if (isPunct(token, '=>')) {
        return isPunct(tokens[i + 1], '{') ? i + 1 : -1;
      }
      if (isPunct(token, ';')) {
        return -1;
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
    const token = tokens[i];
    const prev = tokens[i - 1];
    const next = tokens[i + 1];

    if (token?.kind === 'identifier') {
      if (isPunct(next, '(')) {
        calledIdentifiers.add(token.value);
        if (AUTH_CALL_IDENTIFIERS.has(token.value)) {
          hasDirectAuthCheck = true;
        }
      }
      if (isPunct(prev, '.') && token.value === 'auth') {
        hasDirectAuthCheck = true;
      }
    }
  }

  return { hasDirectAuthCheck, calledIdentifiers };
}

function collectNamedReExports(tokens: readonly Token[], startIndex: number, exported: Set<string>): void {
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
      }
    }

    const isFunctionHead =
      isIdent(token, 'function') && !isPunct(tokens[i - 1], '.');
    if (isFunctionHead) {
      const prev1 = tokens[i - 1];
      const prev2 = tokens[i - 2];
      const prev3 = tokens[i - 3];
      const isAsync = isIdent(prev1, 'async');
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
        while (eqIdx < tokens.length && !isPunct(tokens[eqIdx], '=') && !isPunct(tokens[eqIdx], ';')) {
          eqIdx += 1;
        }
      }
      if (!isPunct(tokens[eqIdx], '=')) {
        continue;
      }
      if (!isIdent(tokens[eqIdx + 1], 'async')) {
        continue;
      }

      let bodyOpen = -1;
      if (isIdent(tokens[eqIdx + 2], 'function')) {
        let cursor = eqIdx + 3;
        if (tokens[cursor]?.kind === 'identifier') {
          cursor += 1;
        }
        if (isPunct(tokens[cursor], '(')) {
          const closeParen = findMatchingDelim(tokens, cursor, '(', ')');
          if (closeParen >= 0) {
            bodyOpen = findFunctionDeclBodyBrace(tokens, closeParen + 1);
          }
        }
      } else {
        bodyOpen = findArrowBodyBrace(tokens, eqIdx + 2);
      }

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
        isAsync: true,
        isExported,
        hasOwnUseServerDirective: hasUseServerPrologue(tokens, bodyOpen + 1),
        ...analysis,
      });
    }
  }

  const normalized = functions.map((fn) =>
    !fn.isExported && reExportedLocalNames.has(fn.name)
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

    for (const relPath of files) {
      const source = await readFile(join(ctx.discovery.rootDir, relPath), 'utf8');
      const parsed = parseModuleFunctions(source);
      const byName = new Map<string, ParsedFunction>();
      for (const fn of parsed.functions) {
        byName.set(fn.name, fn);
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

    if (findings.length === 0) {
      return {
        id: CHECK_ID,
        passed: true,
        severity: 'info',
        summary: `All ${files.length} Server Action file(s) appear to check auth/session state.`,
        evidence: `Inspected ${files.join(', ')}.`,
        durationMs: elapsedMs(startedAt),
      };
    }

    const affectedFiles = Array.from(new Set(findings.map((finding) => finding.filePath)));
    const evidence = findings
      .map((finding) => `${finding.filePath}: ${finding.functionName}()`)
      .join('; ');

    return {
      id: CHECK_ID,
      passed: false,
      severity: 'high',
      summary: `Found ${findings.length} Server Action(s) without recognizable auth or session checks.`,
      evidence,
      affectedTarget: affectedFiles.join(', '),
      fixHint:
        'Verify the caller session and role (e.g., auth(), getServerSession(), cookies(), or supabase.auth) at the start of every Server Action.',
      durationMs: elapsedMs(startedAt),
    };
  },
};
