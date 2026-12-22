import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A stand-in for paid AI APIs, so the attacks, the explorer and the load checks never make real
 * (billed) AI calls while they test the user's app.
 *
 * It answers the OpenAI (chat completions, responses, embeddings, images, models), Anthropic
 * (messages) and Groq shapes, with and without streaming, with one fixed reply. The started app
 * is pointed at it through the base-URL variables the official SDKs read. Every known AI key
 * variable is also replaced with a fake one, so an SDK that ignores the base URL reaches the real
 * provider with a key that does not work and is turned away without being charged.
 */

/** The reply every chat call gets. Plain text, so apps that show it have something to show. */
export const FAKE_AI_REPLY = 'This is a stand-in reply from CrashBuddy. No real AI was called.';

/** Not shaped like a real key, so secret scanners and push protection leave it alone. */
export const FAKE_AI_KEY = 'crashbuddy-fake-ai-key';

/** Tells the Production Cage that calls to this address are outside calls, not the app itself. */
export const FAKE_AI_HOST_ENV = 'CRASHBUDDY_FAKE_AI_HOST';

/** Key variables of AI providers, replaced with {@link FAKE_AI_KEY} in the started app. */
export const AI_KEY_ENV_NAMES: readonly string[] = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'MISTRAL_API_KEY',
  'COHERE_API_KEY',
  'CO_API_KEY',
  'TOGETHER_API_KEY',
  'OPENROUTER_API_KEY',
  'DEEPSEEK_API_KEY',
  'XAI_API_KEY',
  'PERPLEXITY_API_KEY',
  'FIREWORKS_API_KEY',
  'REPLICATE_API_TOKEN',
];

const MAX_BODY_BYTES = 1_000_000;
const OPENAI_EMBEDDING_SIZE = 1536;
const OPENAI_LARGE_EMBEDDING_SIZE = 3072;
const MAX_EMBEDDING_SIZE = 4096;
const MAX_EMBEDDING_INPUTS = 256;
/** A 1x1 transparent PNG, for image generation calls. */
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

/** The variables that point the started app at the stand-in, for an address like `http://127.0.0.1:5000`. */
export function fakeAiEnv(url: string): Record<string, string> {
  const env: Record<string, string> = {
    // OpenAI SDKs (Node 4+, Python 1+) and older Python code.
    OPENAI_BASE_URL: `${url}/v1`,
    OPENAI_API_BASE: `${url}/v1`,
    // Anthropic SDKs add /v1/messages themselves; Groq's add /openai/v1/...
    ANTHROPIC_BASE_URL: url,
    GROQ_BASE_URL: url,
    [FAKE_AI_HOST_ENV]: new URL(url).host,
  };
  for (const name of AI_KEY_ENV_NAMES) {
    env[name] = FAKE_AI_KEY;
  }
  return env;
}

export interface FakeAiHandle {
  /** Address of the stand-in, for example `http://127.0.0.1:41233`. */
  readonly url: string;
  /** What to add to the started app's environment. Holds no real secret. */
  readonly env: Readonly<Record<string, string>>;
  /** How many AI calls the stand-in has answered. */
  requestCount(): number;
  stop(): Promise<void>;
}

type JsonObject = Record<string, unknown>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
  });
  response.end(text);
}

/** Writes server-sent events: `[event name or undefined, data]` pairs, then ends the response. */
function sendEvents(
  response: ServerResponse,
  events: readonly (readonly [string | undefined, string])[],
): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const [event, data] of events) {
    response.write(`${event !== undefined ? `event: ${event}\n` : ''}data: ${data}\n\n`);
  }
  response.end();
}

async function readJsonBody(request: IncomingMessage): Promise<JsonObject | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      return undefined;
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    // Not JSON (for example a multipart audio upload). Treated like an unreadable body.
    return undefined;
  }
}

function modelOf(body: JsonObject, fallback: string): string {
  const model = body['model'];
  return typeof model === 'string' && model.length <= 200 ? model : fallback;
}

/** Apps that ask for JSON output usually `JSON.parse` the reply, so give them valid JSON. */
function wantsJson(body: JsonObject): boolean {
  const format = body['response_format'];
  const textFormat = isRecord(body['text']) ? body['text']['format'] : undefined;
  return (
    (isRecord(format) && format['type'] !== 'text') ||
    (isRecord(textFormat) && textFormat['type'] !== 'text')
  );
}

function openAiError(response: ServerResponse, status: number, message: string): void {
  sendJson(response, status, {
    error: { message, type: 'invalid_request_error', param: null, code: null },
  });
}

function chatCompletion(response: ServerResponse, body: JsonObject, now: number): void {
  const model = modelOf(body, 'gpt-4o-mini');
  const content = wantsJson(body) ? '{}' : FAKE_AI_REPLY;
  const base = { id: 'chatcmpl-crashbuddy', created: now, model };
  if (body['stream'] === true) {
    const chunk = (delta: JsonObject, finish: string | null): string =>
      JSON.stringify({
        ...base,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
    sendEvents(response, [
      [undefined, chunk({ role: 'assistant', content }, null)],
      [undefined, chunk({}, 'stop')],
      [undefined, '[DONE]'],
    ]);
    return;
  }
  sendJson(response, 200, {
    ...base,
    object: 'chat.completion',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, refusal: null },
        logprobs: null,
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

function responsesApi(response: ServerResponse, body: JsonObject, now: number): void {
  const text = wantsJson(body) ? '{}' : FAKE_AI_REPLY;
  const finished = {
    id: 'resp_crashbuddy',
    object: 'response',
    created_at: now,
    status: 'completed',
    model: modelOf(body, 'gpt-4o-mini'),
    output: [
      {
        type: 'message',
        id: 'msg_crashbuddy',
        status: 'completed',
        role: 'assistant',
        content: [{ type: 'output_text', text, annotations: [] }],
      },
    ],
    output_text: text,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
  if (body['stream'] === true) {
    const event = (type: string, extra: JsonObject): readonly [string, string] => [
      type,
      JSON.stringify({ type, ...extra }),
    ];
    sendEvents(response, [
      event('response.created', { response: { ...finished, status: 'in_progress', output: [] } }),
      event('response.output_text.delta', {
        item_id: 'msg_crashbuddy',
        output_index: 0,
        content_index: 0,
        delta: text,
      }),
      event('response.output_text.done', {
        item_id: 'msg_crashbuddy',
        output_index: 0,
        content_index: 0,
        text,
      }),
      event('response.completed', { response: finished }),
    ]);
    return;
  }
  sendJson(response, 200, finished);
}

function embeddings(response: ServerResponse, body: JsonObject): void {
  const model = modelOf(body, 'text-embedding-3-small');
  const requested = body['dimensions'];
  const size =
    typeof requested === 'number' && Number.isInteger(requested) && requested > 0
      ? Math.min(requested, MAX_EMBEDDING_SIZE)
      : model.includes('large')
        ? OPENAI_LARGE_EMBEDDING_SIZE
        : OPENAI_EMBEDDING_SIZE;
  const input = body['input'];
  const count = Array.isArray(input)
    ? Math.min(Math.max(input.length, 1), MAX_EMBEDDING_INPUTS)
    : 1;
  // A unit vector, so cosine similarity code never divides by zero.
  const vector = Array.from({ length: size }, (_, index) => (index === 0 ? 1 : 0));
  sendJson(response, 200, {
    object: 'list',
    data: Array.from({ length: count }, (_, index) => ({
      object: 'embedding',
      index,
      embedding: vector,
    })),
    model,
    usage: { prompt_tokens: 1, total_tokens: 1 },
  });
}

function anthropicMessage(response: ServerResponse, body: JsonObject): void {
  const model = modelOf(body, 'claude-haiku-5-5');
  const message = {
    id: 'msg_crashbuddy',
    type: 'message',
    role: 'assistant',
    model,
    stop_sequence: null,
  };
  if (body['stream'] === true) {
    const event = (type: string, extra: JsonObject): readonly [string, string] => [
      type,
      JSON.stringify({ type, ...extra }),
    ];
    sendEvents(response, [
      event('message_start', {
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      }),
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }),
      event('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: FAKE_AI_REPLY },
      }),
      event('content_block_stop', { index: 0 }),
      event('message_delta', {
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 1 },
      }),
      event('message_stop', {}),
    ]);
    return;
  }
  sendJson(response, 200, {
    ...message,
    content: [{ type: 'text', text: FAKE_AI_REPLY }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

async function answer(
  request: IncomingMessage,
  response: ServerResponse,
  url: string,
): Promise<void> {
  const raw = request.url ?? '/';
  const queryAt = raw.search(/[?#]/);
  // Groq's SDK puts its OpenAI-shaped API under /openai. The AI SDK's Anthropic provider expects
  // the base address to end in /v1 and adds only /messages, so /v1 is optional everywhere.
  const path = (queryAt === -1 ? raw : raw.slice(0, queryAt))
    .replace(/\/+$/, '')
    .replace(/^\/openai(?=\/)/, '')
    .replace(/^\/v1(?=\/)/, '');
  const method = request.method ?? 'GET';
  const now = Math.floor(Date.now() / 1000);

  if (method === 'GET' && path === '/models') {
    request.resume();
    sendJson(response, 200, {
      object: 'list',
      data: [{ id: 'gpt-4o-mini', object: 'model', created: 0, owned_by: 'crashbuddy' }],
    });
    return;
  }
  if (method === 'GET' && path === '/fake-image.png') {
    request.resume();
    const image = Buffer.from(TINY_PNG_BASE64, 'base64');
    response.writeHead(200, {
      'content-type': 'image/png',
      'content-length': String(image.length),
    });
    response.end(image);
    return;
  }
  if (method !== 'POST') {
    request.resume();
    openAiError(response, 404, 'The CrashBuddy AI stand-in does not answer this address.');
    return;
  }

  const body = await readJsonBody(request);
  if (body === undefined) {
    openAiError(response, 400, 'The CrashBuddy AI stand-in could not read this request as JSON.');
    return;
  }
  switch (path) {
    case '/chat/completions':
      chatCompletion(response, body, now);
      return;
    case '/responses':
      responsesApi(response, body, now);
      return;
    case '/embeddings':
      embeddings(response, body);
      return;
    case '/images/generations':
      sendJson(response, 200, {
        created: now,
        data: [{ url: `${url}/fake-image.png`, b64_json: TINY_PNG_BASE64, revised_prompt: '' }],
      });
      return;
    case '/messages':
      anthropicMessage(response, body);
      return;
    default:
      openAiError(response, 404, 'The CrashBuddy AI stand-in does not answer this address.');
  }
}

/** Starts the stand-in on a free port of this machine (127.0.0.1 only). */
export async function startFakeAi(): Promise<FakeAiHandle> {
  let total = 0;
  let url = '';
  const server: Server = createServer((request, response) => {
    total += 1;
    answer(request, response, url).catch(() => {
      // The app hung up mid-request. Nothing is waiting for an answer any more.
      response.destroy();
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen();
    });
  });
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${String(port)}`;

  return {
    url,
    env: fakeAiEnv(url),
    requestCount: () => total,
    stop: () =>
      new Promise<void>((resolveStop) => {
        server.close(() => {
          resolveStop();
        });
        server.closeAllConnections();
      }),
  };
}
