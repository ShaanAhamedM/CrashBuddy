import { afterEach, describe, expect, it } from 'vitest';
import {
  aiEndpointWithoutLimitsCheck,
  findAiUse,
  hasAuthSignal,
  resolveLocalImports,
} from '../src/checks/static/ai-endpoint-without-limits.js';
import { getScoreAreaForCheckId } from '../src/core/score-summary.js';
import { discoverProject } from '../src/discovery/project.js';
import type { CheckResult } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

afterEach(async () => {
  await cleanupTempDirs();
});

const NEXT_PACKAGE = JSON.stringify({ dependencies: { next: '15.0.0', openai: '4.0.0' } });

const OPEN_CHAT_ROUTE = [
  "import OpenAI from 'openai';",
  '',
  'const openai = new OpenAI();',
  '',
  'export async function POST(req: Request) {',
  '  const { messages } = await req.json();',
  "  const reply = await openai.chat.completions.create({ model: 'gpt-4o-mini', messages });",
  '  return Response.json(reply);',
  '}',
].join('\n');

async function runOn(files: Record<string, string>): Promise<CheckResult> {
  const root = await createTempDir();
  await writeFixtureFiles(root, files);
  return aiEndpointWithoutLimitsCheck.run({
    targetPath: root,
    discoveredRoutes: [],
    discovery: await discoverProject(root),
  });
}

describe('findAiUse', () => {
  it('finds AI packages in JavaScript and Python imports', () => {
    expect(findAiUse('route.ts', OPEN_CHAT_ROUTE)).toEqual({ line: 1, provider: 'OpenAI' });
    expect(findAiUse('a.ts', "const Anthropic = require('@anthropic-ai/sdk');")?.provider).toBe(
      'Anthropic',
    );
    expect(findAiUse('a.ts', "import { openai } from '@ai-sdk/openai';")?.provider).toBe(
      'the AI SDK',
    );
    expect(findAiUse('app.py', 'from openai import OpenAI')?.provider).toBe('OpenAI');
    expect(findAiUse('app.py', 'import google.generativeai as genai')?.provider).toBe(
      'Google Gemini',
    );
  });

  it('finds a direct call to an AI API address', () => {
    const code =
      "const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST' });";
    expect(findAiUse('route.js', `// proxy\n${code}`)).toEqual({ line: 2, provider: 'Anthropic' });
  });

  it('ignores commented-out imports and look-alike package names', () => {
    expect(findAiUse('a.ts', "// import OpenAI from 'openai';")).toBeUndefined();
    expect(findAiUse('a.ts', "import x from 'openai-like-thing';")).toBeUndefined();
    expect(findAiUse('a.py', '# import openai')).toBeUndefined();
  });
});

describe('hasAuthSignal', () => {
  it('sees session, token and guard checks', () => {
    expect(hasAuthSignal('a.ts', 'const session = await auth();')).toBe(true);
    expect(hasAuthSignal('a.ts', "const token = req.headers.get('authorization');")).toBe(true);
    expect(hasAuthSignal('a.py', '@login_required\ndef chat(request):')).toBe(true);
    expect(hasAuthSignal('routes/ai.js', 'router.use(auth);')).toBe(true);
    expect(hasAuthSignal('app.js', "app.use(passport.authenticate('jwt'));")).toBe(true);
    expect(hasAuthSignal('a.py', 'def chat(user = Depends(get_current_user)):')).toBe(true);
  });

  it('does not mistake sending our own key to the AI provider for a login check', () => {
    const code = [
      "await fetch('https://api.openai.com/v1/chat/completions', {",
      '  headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },',
      '});',
    ].join('\n');
    expect(hasAuthSignal('route.ts', code)).toBe(false);
  });
});

function importedPaths(relPath: string, content: string, files: ReadonlySet<string>): string[] {
  return resolveLocalImports(relPath, content, files).map((entry) => entry.relPath);
}

describe('resolveLocalImports', () => {
  const files = new Set(['src/lib/ai.ts', 'lib/db/index.ts', 'app/services/llm.py', 'app/x.py']);

  it('follows relative imports and the @/ alias', () => {
    expect(
      importedPaths(
        'src/app/api/chat/route.ts',
        "import { ask } from '@/lib/ai';\nimport db from '../../../../lib/db';\nimport z from 'zod';",
        files,
      ),
    ).toEqual(['lib/db/index.ts', 'src/lib/ai.ts']);
  });

  it('follows Python absolute and relative imports', () => {
    expect(importedPaths('app/main.py', 'from app.services.llm import ask', files)).toEqual([
      'app/services/llm.py',
    ]);
    expect(importedPaths('app/main.py', 'from .x import y', files)).toEqual(['app/x.py']);
  });
});

describe('aiEndpointWithoutLimitsCheck', () => {
  it('counts towards the Security score', () => {
    expect(getScoreAreaForCheckId(aiEndpointWithoutLimitsCheck.id)).toBe('security');
  });

  it('flags a Next.js route that calls OpenAI with no login and no limit', async () => {
    const result = await runOn({
      'package.json': NEXT_PACKAGE,
      'app/api/chat/route.ts': OPEN_CHAT_ROUTE,
    });
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('medium');
    expect(result.evidence).toContain('app/api/chat/route.ts');
    expect(result.evidence).toContain('calls OpenAI with no login check and no rate limit');
  });

  it('flags a route that reaches the AI API through a helper file', async () => {
    const result = await runOn({
      'package.json': NEXT_PACKAGE,
      'src/lib/ai.ts': "import OpenAI from 'openai';\nexport const ai = new OpenAI();",
      'src/app/api/summary/route.ts':
        "import { ai } from '@/lib/ai';\nexport async function POST() { return Response.json(await ai.models.list()); }",
    });
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain(
      'src/app/api/summary/route.ts:1  calls OpenAI (through src/lib/ai.ts)',
    );
  });

  it('passes when the route checks the login', async () => {
    const guarded = OPEN_CHAT_ROUTE.replace(
      '  const { messages }',
      "  const session = await auth();\n  if (!session) return new Response('no', { status: 401 });\n  const { messages }",
    );
    const result = await runOn({ 'package.json': NEXT_PACKAGE, 'app/api/chat/route.ts': guarded });
    expect(result.passed).toBe(true);
    expect(result.summary).toContain('checks the login or limits');
  });

  it('passes when a middleware checks logins for the whole app', async () => {
    const result = await runOn({
      'package.json': NEXT_PACKAGE,
      'app/api/chat/route.ts': OPEN_CHAT_ROUTE,
      'middleware.ts':
        "import { clerkMiddleware } from '@clerk/nextjs/server';\nexport default clerkMiddleware();",
    });
    expect(result.passed).toBe(true);
  });

  it('passes, with a note, when a rate-limit library is installed', async () => {
    const result = await runOn({
      'package.json': JSON.stringify({
        dependencies: { next: '15.0.0', openai: '4.0.0', '@upstash/ratelimit': '2.0.0' },
      }),
      'app/api/chat/route.ts': OPEN_CHAT_ROUTE,
    });
    expect(result.passed).toBe(true);
    expect(result.summary).toContain('rate-limit library is installed');
  });

  it('respects a crashbuddy-ignore comment in the route file', async () => {
    const result = await runOn({
      'package.json': NEXT_PACKAGE,
      'app/api/chat/route.ts': `// crashbuddy-ignore: public demo with a spending cap\n${OPEN_CHAT_ROUTE}`,
    });
    expect(result.passed).toBe(true);
  });

  it('flags an Express route and a Flask route', async () => {
    const result = await runOn({
      'package.json': JSON.stringify({ dependencies: { express: '4.0.0', openai: '4.0.0' } }),
      'server.js': [
        "const express = require('express');",
        "const OpenAI = require('openai');",
        'const app = express();',
        "app.post('/api/ask', async (req, res) => { res.json(await new OpenAI().chat.completions.create(req.body)); });",
        'app.listen(3000);',
      ].join('\n'),
      'api/app.py': [
        'from flask import Flask, request',
        'import anthropic',
        'app = Flask(__name__)',
        "@app.route('/ask', methods=['POST'])",
        'def ask():',
        '    return anthropic.Anthropic().messages.create(**request.json)',
      ].join('\n'),
    });
    expect(result.passed).toBe(false);
    expect(result.evidence).toContain('server.js');
    expect(result.evidence).toContain('calls Anthropic');
  });

  it('passes when no route calls an AI API, and skips a project with no routes', async () => {
    const plain = await runOn({
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
      'app/api/hello/route.ts': 'export function GET() { return Response.json({ hi: 1 }); }',
    });
    expect(plain.passed).toBe(true);
    expect(plain.summary).toBe('No API route calls a paid AI API.');

    const none = await runOn({ 'index.html': '<h1>hi</h1>' });
    expect(none.skipped).toBe(true);
  });
});
