import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  createExAppInvoker,
  type ExAppInvokerDeps,
  MAX_ARTIFACTS,
  MAX_ERROR_DETAILS_CHARS,
} from '../../src/lib/exapp/exAppInvoker.js';
import type { ExecutionContext, HistoryKey } from '../../src/repositories/invokeHistoryRepository.js';
import type { ReceivedJob } from '../../src/lib/queue/exAppQueue.js';
import type { ExAppExecConfig } from '../../src/lib/exapp/config.js';
import { parseInvokableHostnames } from '../../src/lib/exapp/invokableHostnames.js';
import { buildIdempotencyKey } from '../../src/lib/exapp/idempotencyKey.js';

const message = { teamId: 't1', exAppId: 'a1', userId: 'u1', createdDate: '2026-06-02T00:00:00.000Z' };
const job: ReceivedJob = { messageId: 'm1', receiptHandle: 'r1', body: '', receiveCount: 1 };

const baseConfig: ExAppExecConfig = {
  allowPrivateEndpoints: true,
  endpointAllowlist: ['localhost', 'echo-app', '127.0.0.1'],
  invokableHostnames: [],
  httpTimeoutMs: 5000,
  maxResponseBytes: 32 * 1024 * 1024,
  artifactThresholdBytes: 10_240,
};

function jsonResponse(status: number, obj: unknown): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}
function textResponse(status: number, text: string): Response {
  return new Response(text, { status });
}

interface Recorder {
  fetchCalls: { url: string; init: RequestInit }[];
  saved: { key: HistoryKey; statusUrl: string; requestId: string | null }[];
  puts: { bucket: string; key: string; size: number }[];
}

function makeInvoker(opts: {
  ctx: ExecutionContext | null;
  endpoint?: string | null;
  apiKey?: string | null;
  /** 省くと本物の fetch を使う（ループバックのテスト用）。 */
  fetchImpl?: (url: string, init: RequestInit) => Promise<Response>;
  config?: Partial<ExAppExecConfig>;
  artifactsBucket?: string;
  log?: ExAppInvokerDeps['log'];
}) {
  const rec: Recorder = { fetchCalls: [], saved: [], puts: [] };
  const deps: ExAppInvokerDeps = {
    exApps: { async findEndpoint() { return opts.endpoint === undefined ? 'http://echo-app:3000/run' : opts.endpoint; } },
    apiKeys: { async getApiKey() { return opts.apiKey === undefined ? 'secret-key' : opts.apiKey; } },
    histories: {
      async findExecution() { return opts.ctx; },
      async saveExternalState(key, statusUrl, requestId) { rec.saved.push({ key, statusUrl, requestId }); },
    },
    storage: {
      async putObject(bucket, key, body) { rec.puts.push({ bucket, key, size: body.byteLength }); },
    },
    artifactsBucket: opts.artifactsBucket ?? 'artifacts',
    config: { ...baseConfig, ...opts.config },
    ...(opts.log ? { log: opts.log } : {}),
  };
  const fetchImpl = opts.fetchImpl;
  if (fetchImpl) {
    deps.fetchFn = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      rec.fetchCalls.push({ url, init: init ?? {} });
      return fetchImpl(url, init ?? {});
    };
  }
  return { checker: createExAppInvoker(deps), rec };
}

const freshCtx = (): ExecutionContext => ({ inputs: { question: 'hi' }, statusUrl: null, externalRequestId: null, status: 'running' });

test('sync outputs success', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => jsonResponse(200, { outputs: 'hello world' }),
  });
  const res = await checker(message, job);
  assert.deepEqual(res, { done: true, status: 'success', outputs: 'hello world' });
  // 初回 POST：headers と body を検証。
  const call = rec.fetchCalls[0];
  assert.equal(call?.init.method, 'POST');
  const headers = call?.init.headers as Record<string, string>;
  assert.equal(headers['x-api-key'], 'secret-key');
  assert.equal(headers['x-user-id'], 'u1');
  assert.deepEqual(JSON.parse(call?.init.body as string), { inputs: { question: 'hi' } });
});

test('first POST carries an Idempotency-Key that stays the same on redelivery', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    // 1 回目は応答を待ちきれなかった想定で投げ、再配信の 2 回目で同期成功を返す。
    fetchImpl: async () => {
      if (rec.fetchCalls.length === 1) {
        throw new Error('timeout');
      }
      return jsonResponse(200, { outputs: 'ok' });
    },
  });
  await assert.rejects(checker(message, job));
  const res = await checker(message, { ...job, receiveCount: 2 });
  assert.equal(res.done, true);
  assert.equal(rec.fetchCalls.length, 2);
  const first = rec.fetchCalls[0]?.init.headers as Record<string, string>;
  const second = rec.fetchCalls[1]?.init.headers as Record<string, string>;
  const expected = buildIdempotencyKey({
    teamId: message.teamId,
    exAppId: message.exAppId,
    userId: message.userId,
    createdDate: new Date(message.createdDate),
  });
  assert.equal(first['Idempotency-Key'], expected);
  assert.equal(second['Idempotency-Key'], expected);
  // 既存のヘッダはそのまま。
  assert.equal(second['x-api-key'], 'secret-key');
  assert.equal(second['x-user-id'], 'u1');
});

test('status polling GET does not carry an Idempotency-Key', async () => {
  const { checker, rec } = makeInvoker({
    ctx: { ...freshCtx(), statusUrl: 'http://echo-app:3000/status/req-1' },
    fetchImpl: async () => jsonResponse(200, { status: 'IN_PROGRESS' }),
  });
  await checker(message, job);
  const headers = rec.fetchCalls[0]?.init.headers as Record<string, string>;
  assert.equal(rec.fetchCalls[0]?.init.method, 'GET');
  assert.equal('Idempotency-Key' in headers, false);
});

test('sync non-JSON body treated as outputs text', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => textResponse(200, 'just plain text'),
  });
  const res = await checker(message, job);
  assert.deepEqual(res, { done: true, status: 'success', outputs: 'just plain text' });
});

test('sync >=400 is error', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => jsonResponse(500, { message: 'boom' }),
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'error');
});

test('async 202 + status_url persists statusUrl and defers', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://echo-app:3000/requests',
    fetchImpl: async () => jsonResponse(202, { outputs: 'accepted', request_id: 'req-1', status: 'PENDING', status_url: '/status/req-1' }),
  });
  const res = await checker(message, job);
  assert.deepEqual(res, { done: false });
  assert.equal(rec.saved.length, 1);
  // 相対 status_url が endpoint origin に解決される。
  assert.equal(rec.saved[0]?.statusUrl, 'http://echo-app:3000/status/req-1');
  assert.equal(rec.saved[0]?.requestId, 'req-1');
});

test('async 202 with cross-origin status_url is rejected (same-origin guard)', async () => {
  // status_url が allowlist 許可済みでも、初回 endpoint と異なる origin なら fail-closed で拒否する。
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://echo-app:3000/requests',
    config: { allowPrivateEndpoints: true, endpointAllowlist: ['echo-app', 'other-app'] },
    fetchImpl: async () => jsonResponse(202, { request_id: 'req-1', status: 'PENDING', status_url: 'http://other-app:3000/status/req-1' }),
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'error');
  // origin 不一致のため statusUrl は永続化されない。
  assert.equal(rec.saved.length, 0);
});

test('async polling COMPLETED returns success', async () => {
  const { checker, rec } = makeInvoker({
    ctx: { inputs: {}, statusUrl: 'http://echo-app:3000/status/req-1', externalRequestId: 'req-1', status: 'running' },
    fetchImpl: async () => jsonResponse(200, { status: 'COMPLETED', outputs: 'final answer' }),
  });
  const res = await checker(message, job);
  assert.deepEqual(res, { done: true, status: 'success', outputs: 'final answer' });
  // polling は GET。
  assert.equal(rec.fetchCalls[0]?.init.method, 'GET');
});

test('async polling IN_PROGRESS defers', async () => {
  const { checker } = makeInvoker({
    ctx: { inputs: {}, statusUrl: 'http://echo-app:3000/status/req-1', externalRequestId: 'req-1', status: 'running' },
    fetchImpl: async () => jsonResponse(200, { status: 'IN_PROGRESS', progress: '3/5' }),
  });
  assert.deepEqual(await checker(message, job), { done: false });
});

test('async polling ERROR returns error', async () => {
  const { checker } = makeInvoker({
    ctx: { inputs: {}, statusUrl: 'http://echo-app:3000/status/req-1', externalRequestId: 'req-1', status: 'running' },
    fetchImpl: async () => jsonResponse(200, { status: 'ERROR', error: { message: 'failed' } }),
  });
  const res = await checker(message, job);
  assert.equal(res.status, 'error');
  assert.equal(res.done, true);
});

test('SSRF guard blocks private endpoint when not allowlisted', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://192.168.0.9/run',
    config: { allowPrivateEndpoints: true, endpointAllowlist: ['localhost'] },
    fetchImpl: async () => jsonResponse(200, { outputs: 'x' }),
  });
  const res = await checker(message, job);
  assert.equal(res.status, 'error');
  assert.equal(res.done, true);
  // 外部 fetch は呼ばれない。
  assert.equal(rec.fetchCalls.length, 0);
});

test('SSRF guard blocks private endpoint when opt-in disabled', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://localhost:8080/run',
    config: { allowPrivateEndpoints: false, endpointAllowlist: [] },
    fetchImpl: async () => jsonResponse(200, { outputs: 'x' }),
  });
  assert.equal((await checker(message, job)).status, 'error');
  assert.equal(rec.fetchCalls.length, 0);
});

test('public endpoint not in invokable hostnames ends with error and reason code, without leaking the URL', async () => {
  const logs: unknown[][] = [];
  const log = { info: (...args: unknown[]) => logs.push(args), warn: (...args: unknown[]) => logs.push(args) };
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'https://api.example.com/run?key=SECRET-QUERY-VALUE',
    config: { invokableHostnames: parseInvokableHostnames('["other.example.com"]') },
    fetchImpl: async () => jsonResponse(200, { outputs: 'x' }),
    log: log as unknown as ExAppInvokerDeps['log'],
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'error');
  assert.equal(rec.fetchCalls.length, 0);
  const outputs = res.outputs as { error: { message: string; details: { code: string } } };
  assert.equal(outputs.error.details.code, 'EXAPP_ENDPOINT_NOT_INVOKABLE');
  assert.equal(
    outputs.error.message,
    '許可されたエンドポイント以外のURLが指定されたか、URLの形式が不正なためAIアプリの実行はできません。',
  );
  assert.doesNotMatch(JSON.stringify(res), /SECRET-QUERY-VALUE|\/run/);
  const logText = JSON.stringify(logs);
  // ログを捕まえられていること（捕まえ損ねで下の検査が素通りしないように）。
  assert.match(logText, /exapp_endpoint_blocked/);
  assert.match(logText, /EXAPP_ENDPOINT_NOT_INVOKABLE/);
  assert.match(logText, /api\.example\.com/);
  assert.doesNotMatch(logText, /SECRET-QUERY-VALUE|\/run/);
});

test('public endpoint over https in invokable hostnames is called', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'https://api.example.com/run',
    config: { invokableHostnames: parseInvokableHostnames('["api.example.com"]') },
    fetchImpl: async () => jsonResponse(200, { outputs: 'ok' }),
  });
  assert.deepEqual(await checker(message, job), { done: true, status: 'success', outputs: 'ok' });
  assert.equal(rec.fetchCalls[0]?.url, 'https://api.example.com/run');
});

test('public endpoint over http is rejected even with "*"', async () => {
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://api.example.com/run',
    config: { invokableHostnames: parseInvokableHostnames('["*"]') },
    fetchImpl: async () => jsonResponse(200, { outputs: 'x' }),
  });
  const res = await checker(message, job);
  assert.equal(res.status, 'error');
  assert.equal((res.outputs as { error: { details: { code: string } } }).error.details.code, 'EXAPP_ENDPOINT_HTTPS_REQUIRED');
  assert.equal(rec.fetchCalls.length, 0);
});

test('cross-origin status_url ends with the status URL message', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    endpoint: 'http://echo-app:3000/requests',
    config: { allowPrivateEndpoints: true, endpointAllowlist: ['echo-app', 'other-app'] },
    fetchImpl: async () => jsonResponse(202, { request_id: 'req-1', status: 'PENDING', status_url: 'http://other-app:3000/status/req-1' }),
  });
  const res = await checker(message, job);
  const outputs = res.outputs as { error: { message: string; details: { code: string } } };
  assert.equal(outputs.error.details.code, 'EXAPP_STATUS_URL_INVALID');
  assert.equal(outputs.error.message, 'AIアプリの応答（リダイレクトまたはステータスURL）が不正なため実行できません。');
});

test('artifacts are offloaded to storage and referenced', async () => {
  const pngB64 = Buffer.from('PNGDATA').toString('base64');
  const { checker, rec } = makeInvoker({
    ctx: { inputs: {}, statusUrl: 'http://echo-app:3000/status/req-1', externalRequestId: 'req-1', status: 'running' },
    fetchImpl: async () => jsonResponse(200, {
      status: 'COMPLETED',
      outputs: 'see attached',
      artifacts: [{ contents: pngB64, display_name: 'report.pdf' }],
    }),
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'success');
  assert.equal(rec.puts.length, 1);
  const outputs = res.outputs as { outputs: string; artifacts: { displayName: string; s3Url: string }[] };
  assert.equal(outputs.outputs, 'see attached');
  assert.equal(outputs.artifacts[0]?.displayName, 'report.pdf');
  assert.match(outputs.artifacts[0]?.s3Url ?? '', /^s3:\/\/artifacts\/u1\/a1\//);
});

test('large outputs are offloaded above threshold', async () => {
  const big = 'x'.repeat(50);
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    config: { artifactThresholdBytes: 10 },
    fetchImpl: async () => jsonResponse(200, { outputs: big }),
  });
  const res = await checker(message, job);
  assert.equal(rec.puts.length, 1);
  assert.match(rec.puts[0]?.key ?? '', /outputs\.txt$/);
  const outputs = res.outputs as { outputs: string; artifacts: { displayName: string }[] };
  assert.equal(outputs.outputs, '');
  assert.equal(outputs.artifacts[0]?.displayName, 'outputs.txt');
});

test('history not found returns error', async () => {
  const { checker } = makeInvoker({ ctx: null, fetchImpl: async () => jsonResponse(200, {}) });
  const res = await checker(message, job);
  assert.equal(res.status, 'error');
  assert.equal(res.done, true);
});

test('endpoint not configured returns error', async () => {
  const { checker } = makeInvoker({ ctx: freshCtx(), endpoint: null, fetchImpl: async () => jsonResponse(200, {}) });
  assert.equal((await checker(message, job)).status, 'error');
});

// --- 全体の期限と本文の上限（ループバックのサーバーだけを使う） ---

interface LoopbackServer {
  url: string;
  /** 応答の接続が閉じた時刻（サーバーから見て、読み手が中断したか送り終えた）。 */
  closedAt: () => number | undefined;
  close: () => Promise<void>;
}

async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<LoopbackServer> {
  let closedAt: number | undefined;
  const server: Server = createServer((req, res) => {
    res.on('close', () => {
      closedAt = Date.now();
    });
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    closedAt: () => closedAt,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** ヘッダーはすぐ返し、本文を 1 バイトずつ intervalMs ごとに送り続ける（最大 totalMs）。 */
function trickle(status: number, intervalMs: number, totalMs: number) {
  return (_req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(status, { 'content-type': 'text/plain' });
    res.flushHeaders();
    const started = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - started >= totalMs) {
        clearInterval(timer);
        res.end('}');
        return;
      }
      res.write(' ');
    }, intervalMs);
    res.on('close', () => clearInterval(timer));
  };
}

test('a body sent a little at a time is aborted shortly after httpTimeoutMs (first POST)', async () => {
  const server = await startServer(trickle(200, 20, 3000));
  try {
    const { checker } = makeInvoker({
      ctx: freshCtx(),
      endpoint: `${server.url}/run`,
      config: { httpTimeoutMs: 300 },
    });
    const started = Date.now();
    // 期限切れは throw（再試行に回る）。成功扱いにしない。
    await assert.rejects(() => checker(message, job), (err: Error) => err.name === 'TimeoutError');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250 && elapsed < 1000, `elapsed ${elapsed}ms`);
    // 本文のストリームも中断され、サーバー側の接続が閉じている。
    await new Promise((r) => setTimeout(r, 100));
    const closedAt = server.closedAt();
    assert.ok(closedAt !== undefined && closedAt - started < 1000, 'server connection should be closed');
  } finally {
    await server.close();
  }
});

test('a body sent a little at a time is aborted shortly after httpTimeoutMs (status polling)', async () => {
  const server = await startServer(trickle(200, 20, 3000));
  try {
    const { checker } = makeInvoker({
      ctx: { inputs: {}, statusUrl: `${server.url}/status/req-1`, externalRequestId: 'req-1', status: 'running' },
      config: { httpTimeoutMs: 300 },
    });
    const started = Date.now();
    await assert.rejects(() => checker(message, job), (err: Error) => err.name === 'TimeoutError');
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 250 && elapsed < 1000, `elapsed ${elapsed}ms`);
  } finally {
    await server.close();
  }
});

test('a body within the deadline still succeeds over a real connection', async () => {
  const server = await startServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ outputs: 'ok' }));
  });
  try {
    const { checker } = makeInvoker({ ctx: freshCtx(), endpoint: `${server.url}/run`, config: { httpTimeoutMs: 2000 } });
    assert.deepEqual(await checker(message, job), { done: true, status: 'success', outputs: 'ok' });
  } finally {
    await server.close();
  }
});

test('an oversized streamed body is cut off at the limit and ends the job with an error', async () => {
  let sent = 0;
  const server = await startServer((_req, res) => {
    // content-length を付けずに送り続ける（チャンク転送）。
    res.writeHead(200, { 'content-type': 'text/plain' });
    const chunk = Buffer.alloc(16 * 1024, 0x61);
    const timer = setInterval(() => {
      if (sent >= 4 * 1024 * 1024) {
        clearInterval(timer);
        res.end();
        return;
      }
      sent += chunk.byteLength;
      res.write(chunk);
    }, 1);
    res.on('close', () => clearInterval(timer));
  });
  try {
    const { checker } = makeInvoker({
      ctx: freshCtx(),
      endpoint: `${server.url}/run`,
      config: { httpTimeoutMs: 5000, maxResponseBytes: 64 * 1024 },
    });
    const res = await checker(message, job);
    assert.equal(res.done, true);
    assert.equal(res.status, 'error');
    assert.equal((res.outputs as { error: { details: { code: string } } }).error.details.code, 'EXAPP_RESPONSE_TOO_LARGE');
    // 上限を超えたところで読むのをやめ、残りを最後まで受け取らない。
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(server.closedAt() !== undefined, 'server connection should be closed');
    assert.ok(sent < 4 * 1024 * 1024, `sent ${sent} bytes`);
  } finally {
    await server.close();
  }
});

test('a body whose content-length exceeds the limit is rejected without reading it', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    config: { maxResponseBytes: 10 },
    fetchImpl: async () => new Response('x'.repeat(100), { status: 200, headers: { 'content-length': '100' } }),
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'error');
  assert.equal((res.outputs as { error: { details: { code: string } } }).error.details.code, 'EXAPP_RESPONSE_TOO_LARGE');
});

test('a body exactly at the limit is accepted', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    config: { maxResponseBytes: 9 },
    fetchImpl: async () => textResponse(200, '123456789'),
  });
  assert.deepEqual(await checker(message, job), { done: true, status: 'success', outputs: '123456789' });
});

test('the job signal aborts the request', async () => {
  const server = await startServer(trickle(200, 20, 3000));
  try {
    const { checker } = makeInvoker({ ctx: freshCtx(), endpoint: `${server.url}/run`, config: { httpTimeoutMs: 5000 } });
    const started = Date.now();
    await assert.rejects(() => checker(message, job, AbortSignal.timeout(200)), (err: Error) => err.name === 'TimeoutError');
    assert.ok(Date.now() - started < 1000);
  } finally {
    await server.close();
  }
});

test('a large error body is truncated before it is stored in the history', async () => {
  const { checker } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => textResponse(500, 'e'.repeat(MAX_ERROR_DETAILS_CHARS * 3)),
  });
  const res = await checker(message, job);
  assert.equal(res.status, 'error');
  const details = (res.outputs as { error: { details: { truncated: boolean; preview: string } } }).error.details;
  assert.equal(details.truncated, true);
  assert.equal(details.preview.length, MAX_ERROR_DETAILS_CHARS);
});

test('a small error body is stored as is', async () => {
  const { checker } = makeInvoker({ ctx: freshCtx(), fetchImpl: async () => jsonResponse(500, { message: 'boom' }) });
  const res = await checker(message, job);
  assert.deepEqual((res.outputs as { error: { details: unknown } }).error.details, { message: 'boom' });
});

test('a large ERROR detail from status polling is truncated', async () => {
  const { checker } = makeInvoker({
    ctx: { inputs: {}, statusUrl: 'http://echo-app:3000/status/req-1', externalRequestId: 'req-1', status: 'running' },
    fetchImpl: async () => jsonResponse(200, { status: 'ERROR', error: { message: 'x'.repeat(MAX_ERROR_DETAILS_CHARS * 2) } }),
  });
  const res = await checker(message, job);
  const details = (res.outputs as { error: { details: { truncated: boolean } } }).error.details;
  assert.equal(details.truncated, true);
});

test('too many artifacts end the job with an error and nothing is stored', async () => {
  const one = { contents: Buffer.from('A').toString('base64'), display_name: 'a.txt' };
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => jsonResponse(200, { outputs: 'x', artifacts: Array.from({ length: MAX_ARTIFACTS + 1 }, () => one) }),
  });
  const res = await checker(message, job);
  assert.equal(res.done, true);
  assert.equal(res.status, 'error');
  assert.equal((res.outputs as { error: { details: { code: string } } }).error.details.code, 'EXAPP_TOO_MANY_ARTIFACTS');
  assert.equal(rec.puts.length, 0);
});

test('artifacts up to the limit are stored', async () => {
  const one = { contents: Buffer.from('A').toString('base64'), display_name: 'a.txt' };
  const { checker, rec } = makeInvoker({
    ctx: freshCtx(),
    fetchImpl: async () => jsonResponse(200, { outputs: 'x', artifacts: Array.from({ length: MAX_ARTIFACTS }, () => one) }),
  });
  const res = await checker(message, job);
  assert.equal(res.status, 'success');
  assert.equal(rec.puts.length, MAX_ARTIFACTS);
});
