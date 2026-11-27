import { describe, expect, it } from 'vitest';
import { extractRouteMethods, hasUseServerDirective } from '../src/discovery/source-analyzer.js';

describe('extractRouteMethods', () => {
  it('detects HEAD and OPTIONS handlers', () => {
    const source = [
      'export async function HEAD() { return new Response(null); }',
      'export const OPTIONS = () => new Response(null);',
    ].join('\n');
    expect(extractRouteMethods(source)).toEqual(['HEAD', 'OPTIONS']);
  });

  it('detects destructured exports such as Auth.js `export const { GET, POST } = handlers`', () => {
    expect(extractRouteMethods("import { handlers } from '@/auth';\nexport const { GET, POST } = handlers;\n")).toEqual([
      'GET',
      'POST',
    ]);
    expect(
      extractRouteMethods('export const { handlers: { GET, POST }, auth } = NextAuth(config);'),
    ).toEqual(['GET', 'POST']);
    expect(extractRouteMethods('export const { get: GET, put = fallback } = api;')).toEqual(['GET']);
    expect(extractRouteMethods('export const [GET, POST] = makeHandlers();')).toEqual([
      'GET',
      'POST',
    ]);
  });

  it('detects multiple declarators in one export statement', () => {
    expect(
      extractRouteMethods('export const GET = handler, POST = otherHandler;\n'),
    ).toEqual(['GET', 'POST']);
  });

  it('does not treat type arguments in an annotation as extra declarators', () => {
    expect(
      extractRouteMethods('export const GET: Handler<Request, POST> = async () => new Response();'),
    ).toEqual(['GET']);
  });

  it('ignores export-looking text inside strings, template literals, and regexes', () => {
    const source = [
      'const doc = "export async function DELETE() {}";',
      "const snippet = 'export const PUT = 1';",
      'const tpl = `',
      '  export function PATCH() {}',
      '  ${value}',
      '  export { x as OPTIONS }',
      '`;',
      "const re = /export function HEAD/;",
      'export function GET() { return new Response(); }',
    ].join('\n');
    expect(extractRouteMethods(source)).toEqual(['GET']);
  });

  it('ignores commented exports and type-only export specifiers', () => {
    const source = [
      '// export async function PUT() {}',
      '/* export const PATCH = () => null; */',
      'type DELETE = string;',
      'export { type DELETE };',
      'export type { POST } from "./types";',
      'function handler() {}',
      'export { handler as GET };',
    ].join('\n');
    expect(extractRouteMethods(source)).toEqual(['GET']);
  });

  it('detects re-exports and string export names', () => {
    expect(extractRouteMethods("export { GET, POST } from './shared';")).toEqual(['GET', 'POST']);
    expect(extractRouteMethods('export { h as "PUT" };')).toEqual(['PUT']);
  });

  it('does not match method names that are only prefixes of other identifiers', () => {
    expect(
      extractRouteMethods('export function GET_HELPER() {}\nexport const POSTS = [];'),
    ).toEqual([]);
  });
});

describe('hasUseServerDirective', () => {
  it('detects module-level and function-level directives', () => {
    expect(hasUseServerDirective("'use server';\nexport async function a() {}")).toBe(true);
    expect(hasUseServerDirective('"use strict";\n"use server"\nexport async function a() {}')).toBe(true);
    expect(hasUseServerDirective('#!/usr/bin/env node\n"use server";')).toBe(true);
    expect(
      hasUseServerDirective('async function save(fd: FormData) {\n  "use server";\n}'),
    ).toBe(true);
    expect(
      hasUseServerDirective("const save = async () => { 'use server'; return 1; };"),
    ).toBe(true);
    expect(
      hasUseServerDirective(
        "async function save(fd: FormData): Promise<{ ok: boolean }> {\n  'use server'\n  return { ok: true };\n}",
      ),
    ).toBe(true);
  });

  it('ignores the directive inside template literals and strings', () => {
    const source = [
      'const fixture = `',
      "'use server';",
      'export async function x() {}',
      '`;',
      "const other = \"'use server';\";",
    ].join('\n');
    expect(hasUseServerDirective(source)).toBe(false);
  });

  it('ignores the directive when it is part of an expression or not in a prologue', () => {
    expect(hasUseServerDirective("const directive =\n  'use server'\n")).toBe(false);
    expect(hasUseServerDirective("const list = [\n'use server'\n];")).toBe(false);
    expect(hasUseServerDirective("import x from 'y';\n'use server';\n")).toBe(false);
    expect(hasUseServerDirective("function f() { doThing(); 'use server'; }")).toBe(false);
    expect(hasUseServerDirective("if (ok) { 'use server'; }")).toBe(false);
    expect(hasUseServerDirective("const o = { 'use server': true };")).toBe(false);
    expect(hasUseServerDirective("'use server'.toUpperCase();")).toBe(false);
    expect(hasUseServerDirective("// 'use server';\nexport const a = 1;")).toBe(false);
    expect(hasUseServerDirective("'use client';")).toBe(false);
  });
});
