import { afterEach, describe, expect, it, vi } from 'vitest';
import { isFakeAiHost } from '../src/harness/cage-outbound-trap.js';
import { parseProjectConfig } from '../src/core/project-config.js';
import { runAudit } from '../src/core/audit-runner.js';
import {
  AI_KEY_ENV_NAMES,
  FAKE_AI_HOST_ENV,
  FAKE_AI_KEY,
  FAKE_AI_REPLY,
  fakeAiEnv,
  startFakeAi,
  type FakeAiHandle,
} from '../src/services/fake-ai.js';
import type { CheckContext, CheckPlugin, CheckResult } from '../src/types/check.js';
import { cleanupTempDirs, createTempDir, writeFixtureFiles } from './helpers/fixtures.js';

let running: FakeAiHandle | undefined;

afterEach(async () => {
  await running?.stop();
  running = undefined;
  await cleanupTempDirs();
});

async function post(path: string, body: unknown): Promise<Response> {
  running ??= await startFakeAi();
  return fetch(`${running.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('fakeAiEnv', () => {
  it('points the SDKs at the stand-in and replaces every AI key with a fake one', () => {
    const env = fakeAiEnv('http://127.0.0.1:4100');
    expect(env['OPENAI_BASE_URL']).toBe('http://127.0.0.1:4100/v1');
    expect(env['ANTHROPIC_BASE_URL']).toBe('http://127.0.0.1:4100');
    expect(env[FAKE_AI_HOST_ENV]).toBe('127.0.0.1:4100');
    for (const name of AI_KEY_ENV_NAMES) {
      expect(env[name]).toBe(FAKE_AI_KEY);
    }
  });
});

describe('startFakeAi', () => {
  it('answers OpenAI chat completions, with and without streaming', async () => {
    const plain = await post('/v1/chat/completions', { model: 'gpt-x', messages: [] });
    const json = (await plain.json()) as {
      model: string;
      choices: { message: { content: string } }[];
    };
    expect(json.model).toBe('gpt-x');
    expect(json.choices[0]?.message.content).toBe(FAKE_AI_REPLY);

    const streamed = await post('/v1/chat/completions', { stream: true, messages: [] });
    expect(streamed.headers.get('content-type')).toContain('text/event-stream');
    const text = await streamed.text();
    expect(text).toContain(FAKE_AI_REPLY);
    expect(text.trim().endsWith('data: [DONE]')).toBe(true);
  });

  it('gives valid JSON to apps that ask for JSON output', async () => {
    const response = await post('/v1/chat/completions', {
      response_format: { type: 'json_object' },
      messages: [],
    });
    const json = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(JSON.parse(json.choices[0]?.message.content ?? 'x')).toEqual({});
  });

  it('answers Anthropic messages at /v1/messages and at /messages', async () => {
    for (const path of ['/v1/messages', '/messages']) {
      const response = await post(path, { model: 'claude-x', max_tokens: 5, messages: [] });
      const json = (await response.json()) as { content: { text: string }[]; stop_reason: string };
      expect(json.content[0]?.text).toBe(FAKE_AI_REPLY);
      expect(json.stop_reason).toBe('end_turn');
    }
    const streamed = await (await post('/v1/messages', { stream: true, messages: [] })).text();
    expect(streamed).toContain('event: message_start');
    expect(streamed).toContain('event: message_stop');
  });

  it('answers embeddings with the size the model or the request asks for', async () => {
    const small = (await (
      await post('/v1/embeddings', { model: 'text-embedding-3-small', input: ['a', 'b'] })
    ).json()) as { data: { embedding: number[] }[] };
    expect(small.data.map((item) => item.embedding.length)).toEqual([1536, 1536]);

    const sized = (await (
      await post('/v1/embeddings', { model: 'text-embedding-3-large', input: 'a', dimensions: 256 })
    ).json()) as { data: { embedding: number[] }[] };
    expect(sized.data[0]?.embedding.length).toBe(256);
  });

  it('answers Groq paths, the Responses API, and refuses what it does not know', async () => {
    const groq = (await (await post('/openai/v1/chat/completions', { messages: [] })).json()) as {
      choices: { message: { content: string } }[];
    };
    expect(groq.choices[0]?.message.content).toBe(FAKE_AI_REPLY);

    const responses = (await (await post('/v1/responses', { input: 'hi' })).json()) as {
      output_text: string;
    };
    expect(responses.output_text).toBe(FAKE_AI_REPLY);

    expect((await post('/v1/audio/speech', {})).status).toBe(404);
    expect((await post('/v1/chat/completions', 'not json')).status).toBe(400);
    expect(running?.requestCount()).toBe(4);
  });
});

describe('isFakeAiHost', () => {
  it('matches only the stand-in address set for this process', () => {
    vi.stubEnv(FAKE_AI_HOST_ENV, '127.0.0.1:4100');
    try {
      expect(isFakeAiHost('127.0.0.1:4100')).toBe(true);
      expect(isFakeAiHost('127.0.0.1:3000')).toBe(false);
      vi.stubEnv(FAKE_AI_HOST_ENV, '');
      expect(isFakeAiHost('127.0.0.1:4100')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('realAiCalls in crashbuddy.json', () => {
  it('is read as true or false and refuses anything else', () => {
    expect(parseProjectConfig({ realAiCalls: true }).config.realAiCalls).toBe(true);
    expect(() => parseProjectConfig({ realAiCalls: 'yes' })).toThrow(/true or false/);
  });
});

/** An app whose home page asks "OpenAI" for a reply, the way a chat demo would. */
const AI_APP_JS = [
  "require('http').createServer(async (q, s) => {",
  "  const base = process.env.OPENAI_BASE_URL || 'https://api.invalid/v1';",
  '  let reply = "no reply";',
  '  try {',
  "    const r = await fetch(base + '/chat/completions', {",
  "      method: 'POST',",
  "      headers: { authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'content-type': 'application/json' },",
  "      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [] }),",
  '    });',
  '    reply = (await r.json()).choices[0].message.content;',
  '  } catch (e) { reply = "call failed"; }',
  "  s.end(JSON.stringify({ reply, key: process.env.OPENAI_API_KEY, extra: process.env.FROM_CONFIG || '' }));",
  "}).listen(process.env.PORT, '127.0.0.1');",
].join('\n');

function homePageReader(seen: { body?: string }): CheckPlugin {
  return {
    id: 'runtime/home-reader',
    name: 'Home reader',
    category: 'chaos',
    requiresServer: true,
    async run(ctx: CheckContext): Promise<CheckResult> {
      if (ctx.localUrl !== undefined) {
        seen.body = await (await fetch(ctx.localUrl)).text();
      }
      return {
        id: 'runtime/home-reader',
        passed: true,
        severity: 'info',
        summary: 'ok',
        evidence: '',
        durationMs: 1,
      };
    },
  };
}

async function auditAiApp(config: Record<string, unknown>) {
  const dir = await createTempDir();
  await writeFixtureFiles(dir, {
    'crashbuddy.json': JSON.stringify({ start: 'node app.js', ...config }),
    'app.js': AI_APP_JS,
  });
  const seen: { body?: string } = {};
  const logs: string[] = [];
  await runAudit({
    targetDir: dir,
    browser: false,
    plugins: [homePageReader(seen)],
    onLog: (line) => logs.push(line),
    onWarn: () => undefined,
  });
  return { seen: JSON.parse(seen.body ?? '{}') as Record<string, string>, logs: logs.join('') };
}

describe('runAudit and the AI stand-in', () => {
  it("answers the app's AI calls, with a fake key, and says so at the end", async () => {
    const { seen, logs } = await auditAiApp({ env: { FROM_CONFIG: 'kept' } });
    expect(seen['reply']).toBe(FAKE_AI_REPLY);
    expect(seen['key']).toBe(FAKE_AI_KEY);
    // The project's own env setting still reaches the app.
    expect(seen['extra']).toBe('kept');
    expect(logs).toMatch(/AI stand-in answered \d+ AI API call\(s\), so no real/);
  }, 60_000);

  it('leaves the app alone when crashbuddy.json allows real AI calls', async () => {
    const { seen, logs } = await auditAiApp({ realAiCalls: true });
    expect(seen['reply']).toBe('call failed');
    expect(seen['key']).not.toBe(FAKE_AI_KEY);
    expect(logs).toContain('real calls allowed by crashbuddy.json');
  }, 60_000);
});
