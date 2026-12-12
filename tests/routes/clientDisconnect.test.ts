import assert from 'node:assert/strict';
import http, { type Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import type { AuthContext } from '../../src/lib/auth/context.js';
import { USER_GROUP } from '../../src/lib/auth/groups.js';
import { errorHandler } from '../../src/lib/http/createApiHandler.js';
import type { ImageClient, ImageGenerateInput } from '../../src/lib/image/imageClient.js';
import { LlmAbstractionClient } from '../../src/lib/llm/llmAbstractionClient.js';
import { createOpenAICompatAdapter } from '../../src/llm/adapters/openaiCompatAdapter.js';
import { requestContext } from '../../src/middleware/requestContext.js';
import { createImageRouter } from '../../src/routes/image/index.js';
import { createPredictRouter } from '../../src/routes/predict/index.js';

// 利用者が接続を切ったとき、LLM・画像生成のバックエンドへの要求が止まること。
// predict 系は実物の LlmAbstractionClient＋OpenAI 互換アダプタを通し、バックエンド（Ollama 等）の代わりに
// fetch を差し替えて、その要求の signal が abort されるかを見る。

/** バックエンドへの 1 回の要求の記録。 */
interface BackendCall {
  signal: AbortSignal | undefined;
}

type BackendMode = 'hang' | 'complete';
let backendMode: BackendMode = 'hang';
let calls: BackendCall[] = [];
let onBackendCalled: (() => void) | undefined;

function abortError(): Error {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
}

const completion = {
  id: 'c1',
  object: 'chat.completion',
  created: 0,
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: '完了' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

function sseLine(content: string, finish: string | null = null): string {
  const chunk = { id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: finish }] };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/**
 * バックエンドの代わりの fetch。'hang' は応答（ストリームなら最初の 1 チャンクのあと）を返さずに待ち、
 * signal が abort されたら実物の fetch と同じく AbortError で終わる。'complete' はすぐに最後まで返す。
 */
const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const signal = init?.signal ?? undefined;
  calls.push({ signal });
  onBackendCalled?.();
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as { stream?: boolean }) : {};

  if (backendMode === 'complete') {
    if (body.stream) {
      return new Response(`${sseLine('完')}${sseLine('了', 'stop')}data: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    return new Response(JSON.stringify(completion), { status: 200, headers: { 'content-type': 'application/json' } });
  }

  if (body.stream) {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sseLine('途中')));
        signal?.addEventListener('abort', () => controller.error(abortError()), { once: true });
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}) as typeof fetch;

// ── 画像生成：中断を受け取るまで待つ fake（アダプタの取り消しは sdcppAdapter.test.ts で見る） ──
let imageInputs: ImageGenerateInput[] = [];
const fakeImage: ImageClient = {
  generateImage(input) {
    imageInputs.push(input);
    onBackendCalled?.();
    if (backendMode === 'complete') {
      return Promise.resolve('BASE64IMAGE');
    }
    return new Promise<string>((_resolve, reject) => {
      input.signal?.addEventListener('abort', () => reject(abortError()), { once: true });
    });
  },
};

const fakeChats = {
  async findById() {
    return null;
  },
  async setTitle(): Promise<never> {
    throw new Error('not used');
  },
};

let server: Server | undefined;
let port = 0;
const auth: AuthContext = { userId: 'u1', groups: [USER_GROUP], claims: {} };

before(async () => {
  const llm = new LlmAbstractionClient(() =>
    createOpenAICompatAdapter({
      backend: 'ollama',
      baseURL: 'http://ollama:11434/v1',
      apiKey: 'ollama',
      defaultModel: 'm',
      timeoutMs: 60_000,
      fetch: fakeFetch,
    }),
  );
  const app = express();
  app.use(requestContext);
  app.use(express.json());
  app.use((req, _res, next) => {
    req.auth = auth;
    next();
  });
  app.use('/api', createPredictRouter({ llm, chats: fakeChats }));
  app.use('/api', createImageRouter({ image: fakeImage }));
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server?.address();
      port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });
});

after(() => server?.close());

beforeEach(() => {
  backendMode = 'hang';
  calls = [];
  imageInputs = [];
  onBackendCalled = undefined;
  delete process.env.MODEL_IDS;
});

const predictBody = { model: { type: 'bedrock', modelId: '' }, messages: [{ role: 'user', content: 'こんにちは' }], id: 'r1' };

/** 1 回目のバックエンド呼び出しを待つ。 */
function backendCalled(): Promise<void> {
  return new Promise((resolve) => {
    onBackendCalled = resolve;
  });
}

/** signal が abort されるまで待つ（来なければ期限で失敗）。 */
function waitForAbort(signal: AbortSignal | undefined, ms = 2_000): Promise<void> {
  assert.ok(signal, 'バックエンドへの要求に signal が付いていない');
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('バックエンドへの要求が abort されなかった')), ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/**
 * POST を送り、条件が満たされたら接続を切る。`afterFirstChunk` は応答の最初のデータを受け取ってから切る
 * （ストリームの途中で切る）。そうでなければ、バックエンドが呼ばれた時点で（応答の前に）切る。
 */
async function postThenDisconnect(path: string, body: unknown, afterFirstChunk: boolean): Promise<void> {
  const called = backendCalled();
  const payload = JSON.stringify(body);
  await new Promise<void>((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
    });
    req.on('error', () => {
      /* 自分で切ったときの ECONNRESET 等は想定どおり。 */
    });
    if (afterFirstChunk) {
      req.on('response', (res) => {
        res.once('data', () => {
          req.destroy();
          resolve();
        });
        res.on('error', () => {});
      });
    } else {
      called.then(() => {
        req.destroy();
        resolve();
      }, reject);
    }
    req.end(payload);
  });
}

/** 応答を最後まで受け取ってから、サーバ側の close が処理されるのを少し待つ。 */
async function postToCompletion(path: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 50));
  return { status: res.status, text };
}

test('predict/stream: 途中で接続を切ると、バックエンドへの要求が abort される', async () => {
  await postThenDisconnect('/api/predict/stream', predictBody, true);
  assert.equal(calls.length, 1);
  await waitForAbort(calls[0]?.signal);
});

test('predict（ストリームでない）: 応答の前に接続を切ると、バックエンドへの要求が abort される', async () => {
  await postThenDisconnect('/api/predict', predictBody, false);
  assert.equal(calls.length, 1);
  await waitForAbort(calls[0]?.signal);
});

test('predict/stream: 最後まで返した場合は abort されない', async () => {
  backendMode = 'complete';
  const { status, text } = await postToCompletion('/api/predict/stream', predictBody);
  assert.equal(status, 200);
  assert.match(text, /完/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.signal?.aborted, false);
});

test('predict（ストリームでない）: 最後まで返した場合は abort されない', async () => {
  backendMode = 'complete';
  const { status, text } = await postToCompletion('/api/predict', predictBody);
  assert.equal(status, 200);
  assert.equal(JSON.parse(text), '完了');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.signal?.aborted, false);
});

test('image/generate: 応答の前に接続を切ると、生成への signal が abort される', async () => {
  await postThenDisconnect('/api/image/generate', { params: { textToImageParams: { text: 'a cat' } } }, false);
  assert.equal(imageInputs.length, 1);
  await waitForAbort(imageInputs[0]?.signal);
});

test('image/generate: 最後まで返した場合は abort されない', async () => {
  backendMode = 'complete';
  const { status, text } = await postToCompletion('/api/image/generate', { params: { textToImageParams: { text: 'a cat' } } });
  assert.equal(status, 200);
  assert.equal(JSON.parse(text), 'BASE64IMAGE');
  assert.equal(imageInputs[0]?.signal?.aborted, false);
});
