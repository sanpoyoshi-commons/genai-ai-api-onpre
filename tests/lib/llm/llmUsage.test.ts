import assert from 'node:assert/strict';
import { test } from 'node:test';
import pino from 'pino';
import type { LLMAdapter } from '../../../src/llm/adapters/base.js';
import { LLMError } from '../../../src/llm/errors.js';
import type { ChatChunk, ChatInput, ChatOutput } from '../../../src/llm/types.js';
import { ESTIMATED_TOKENS_PER_IMAGE, LlmAbstractionClient } from '../../../src/lib/llm/llmAbstractionClient.js';
import {
  estimateCostUsd,
  isCloudBackend,
  type LlmUsageConfig,
  loadLlmUsageConfig,
  parsePricing,
} from '../../../src/lib/llm/usage/config.js';
import {
  isLlmUsageBlockedError,
  type LlmUsageReport,
  LlmUsageTracker,
} from '../../../src/lib/llm/usage/tracker.js';
import { runWithRequestContext } from '../../../src/middleware/requestContext.js';
import type { CostTotals, LlmUsageRow, LlmUsageStore } from '../../../src/repositories/llmUsageRepository.js';

// ── 共通の fake ────────────────────────────────────────────────────────────

function fakeStore(totals: CostTotals = { dailyUsd: 0, monthlyUsd: 0 }, opts: { failInsert?: boolean } = {}) {
  const rows: LlmUsageRow[] = [];
  const store: LlmUsageStore & { rows: LlmUsageRow[]; totals: CostTotals; totalsCalls: string[] } = {
    rows,
    totals,
    totalsCalls: [],
    async insert(row) {
      if (opts.failInsert) {
        throw new Error('db down');
      }
      rows.push(row);
    },
    async costTotals(tz) {
      store.totalsCalls.push(tz);
      return store.totals;
    },
  };
  return store;
}

function config(overrides: Partial<LlmUsageConfig> = {}): LlmUsageConfig {
  return {
    pricing: new Map([['gpt-test', { inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 }]]),
    timeZone: 'UTC',
    ...overrides,
  };
}

const USAGE = { promptTokens: 1000, completionTokens: 500, totalTokens: 1500, estimatedCostUsd: 0 };

function adapter(
  backend: string,
  opts: { text?: string; chunks?: ChatChunk[]; error?: unknown; onCall?: () => void } = {},
): LLMAdapter {
  return {
    backend,
    async chat() {
      opts.onCall?.();
      if (opts.error) {
        throw opts.error;
      }
      const out: ChatOutput = {
        message: { role: 'assistant', content: opts.text ?? '答え' },
        stopReason: 'end_turn',
        usage: USAGE,
      };
      return out;
    },
    async *chatStream() {
      opts.onCall?.();
      if (opts.error) {
        throw opts.error;
      }
      for (const c of opts.chunks ?? []) {
        yield c;
      }
    },
  };
}

/** ログを捕まえる pino（JSON 1 行ずつ）。 */
function captureLogger() {
  const lines: string[] = [];
  const log = pino({ level: 'debug' }, { write: (s: string) => lines.push(s) });
  return { log, lines };
}

function inContext<T>(fn: () => Promise<T>, log = captureLogger().log): Promise<T> {
  return runWithRequestContext({ requestId: 'req-1', userId: 'user-1', log }, fn);
}

async function drain(it: AsyncIterable<string>): Promise<string> {
  let s = '';
  for await (const t of it) {
    s += t;
  }
  return s;
}

const input = { model: 'gpt-test', messages: [{ role: 'user' as const, content: 'q' }], requestId: 'req-1' };

// ── 設定 ──────────────────────────────────────────────────────────────────

test('config: pricing JSON is parsed, invalid values stop start-up', () => {
  const p = parsePricing('{"gpt-4.1-mini":{"inputUsdPerMTok":0.4,"outputUsdPerMTok":1.6}}');
  assert.deepEqual(p.get('gpt-4.1-mini'), { inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 });
  assert.equal(parsePricing(undefined).size, 0);
  assert.equal(parsePricing('  ').size, 0);
  assert.throws(() => parsePricing('not json'));
  assert.throws(() => parsePricing('[]'));
  assert.throws(() => parsePricing('{"m":{"inputUsdPerMTok":-1,"outputUsdPerMTok":1}}'));
  assert.throws(() => parsePricing('{"m":{"inputUsdPerMTok":1}}'));
});

test('config: budgets and time zone', () => {
  const c = loadLlmUsageConfig({ LLM_BUDGET_USD_DAILY: '5', LLM_BUDGET_USD_MONTHLY: '100', LLM_BUDGET_TZ: 'UTC' });
  assert.equal(c.budgetDailyUsd, 5);
  assert.equal(c.budgetMonthlyUsd, 100);
  assert.equal(c.timeZone, 'UTC');
  const d = loadLlmUsageConfig({});
  assert.equal(d.budgetDailyUsd, undefined);
  assert.equal(d.budgetMonthlyUsd, undefined);
  assert.equal(d.timeZone, 'Asia/Tokyo');
  assert.equal(loadLlmUsageConfig({ LLM_BUDGET_TZ: '  ' }).timeZone, 'Asia/Tokyo');
  assert.throws(() => loadLlmUsageConfig({ LLM_BUDGET_TZ: 'Mars/Olympus' }), /LLM_BUDGET_TZ/);
  assert.throws(() => loadLlmUsageConfig({ LLM_BUDGET_USD_DAILY: '0' }), /LLM_BUDGET_USD_DAILY/);
  assert.throws(() => loadLlmUsageConfig({ LLM_BUDGET_USD_MONTHLY: 'abc' }), /LLM_BUDGET_USD_MONTHLY/);
});

test('config: cloud backends and cost formula', () => {
  for (const b of ['openai', 'anthropic', 'gemini', 'bedrock']) assert.equal(isCloudBackend(b), true, b);
  for (const b of ['ollama', 'vllm']) assert.equal(isCloudBackend(b), false, b);
  assert.equal(estimateCostUsd({ inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 }, 1000, 500), (1000 * 0.4 + 500 * 1.6) / 1e6);
});

// ── 記録 ──────────────────────────────────────────────────────────────────

test('generate: records a succeeded row with tokens, cost and request context', async () => {
  const store = fakeStore();
  const client = new LlmAbstractionClient(() => adapter('openai'), undefined, new LlmUsageTracker(store, config()));
  let report: LlmUsageReport | undefined;
  await inContext(() => client.generate({ ...input, useCase: 'predict', onUsage: (r) => (report = r) }));
  assert.equal(store.rows.length, 1);
  const row = store.rows[0];
  assert.equal(row?.status, 'succeeded');
  assert.equal(row?.userId, 'user-1');
  assert.equal(row?.requestId, 'req-1');
  assert.equal(row?.useCase, 'predict');
  assert.equal(row?.backend, 'openai');
  assert.equal(row?.model, 'gpt-test');
  assert.equal(row?.promptTokens, 1000);
  assert.equal(row?.completionTokens, 500);
  assert.equal(row?.estimatedCostUsd, (1000 * 0.4 + 500 * 1.6) / 1e6);
  assert.equal(report?.estimatedCostUsd, row?.estimatedCostUsd);
  assert.equal(report?.budgetWarning, undefined);
});

test('generate: local backend costs 0 and skips pricing and budget', async () => {
  const store = fakeStore({ dailyUsd: 999, monthlyUsd: 999 });
  const tracker = new LlmUsageTracker(store, config({ pricing: new Map(), budgetDailyUsd: 1 }));
  const client = new LlmAbstractionClient(() => adapter('ollama'), undefined, tracker);
  await inContext(() => client.generate({ ...input, model: 'gemma4:e2b', useCase: 'rag' }));
  assert.equal(store.rows[0]?.status, 'succeeded');
  assert.equal(store.rows[0]?.estimatedCostUsd, 0);
  assert.equal(store.totalsCalls.length, 0);
});

test('generate: failed and aborted calls are recorded with their status', async () => {
  const store = fakeStore();
  const tracker = new LlmUsageTracker(store, config());
  const failing = new LlmAbstractionClient(() => adapter('ollama', { error: new Error('boom') }), undefined, tracker);
  await assert.rejects(inContext(() => failing.generate({ ...input, useCase: 'predict' })));
  const aborting = new LlmAbstractionClient(
    () => adapter('ollama', { error: new LLMError({ code: 'ABORTED', backend: 'ollama', message: 'aborted' }) }),
    undefined,
    tracker,
  );
  await assert.rejects(inContext(() => aborting.generate({ ...input, useCase: 'predict' })));
  assert.deepEqual(
    store.rows.map((r) => r.status),
    ['failed', 'aborted'],
  );
});

test('generateStream: usage chunk is recorded and handed to onUsage', async () => {
  const store = fakeStore();
  const chunks: ChatChunk[] = [
    { type: 'text_delta', text: 'こん' },
    { type: 'text_delta', text: 'にちは' },
    { type: 'usage', usage: { promptTokens: 12, completionTokens: 34, totalTokens: 46, estimatedCostUsd: 0 } },
  ];
  const client = new LlmAbstractionClient(() => adapter('ollama', { chunks }), undefined, new LlmUsageTracker(store, config()));
  let report: LlmUsageReport | undefined;
  const text = await inContext(() =>
    drain(client.generateStream({ ...input, model: 'gemma4:e2b', useCase: 'predict_stream', onUsage: (r) => (report = r) })),
  );
  assert.equal(text, 'こんにちは');
  assert.equal(store.rows[0]?.status, 'succeeded');
  assert.equal(store.rows[0]?.promptTokens, 12);
  assert.equal(store.rows[0]?.completionTokens, 34);
  assert.equal(report?.model, 'gemma4:e2b');
  assert.equal(report?.promptTokens, 12);
  assert.equal(report?.completionTokens, 34);
  assert.equal(report?.estimatedCostUsd, 0);
  assert.equal(typeof report?.latencyMs, 'number');
});

test('generateStream: a caller that stops reading is recorded as aborted', async () => {
  const store = fakeStore();
  const chunks: ChatChunk[] = [
    { type: 'text_delta', text: 'a' },
    { type: 'text_delta', text: 'b' },
    { type: 'usage', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, estimatedCostUsd: 0 } },
  ];
  const client = new LlmAbstractionClient(() => adapter('ollama', { chunks }), undefined, new LlmUsageTracker(store, config()));
  let report: LlmUsageReport | undefined;
  await inContext(async () => {
    for await (const _ of client.generateStream({ ...input, useCase: 'predict_stream', onUsage: (r) => (report = r) })) {
      break;
    }
  });
  assert.deepEqual(
    store.rows.map((r) => r.status),
    ['aborted'],
  );
  assert.equal(report, undefined);
});

test('recording failure does not stop the response and logs llm_usage_write_failed', async () => {
  const store = fakeStore(undefined, { failInsert: true });
  const { log, lines } = captureLogger();
  const client = new LlmAbstractionClient(() => adapter('ollama'), undefined, new LlmUsageTracker(store, config()));
  const text = await inContext(() => client.generate({ ...input, useCase: 'predict' }), log);
  assert.equal(text, '答え');
  assert.match(lines.join(''), /llm_usage_write_failed/);
});

test('llm_call_succeeded log carries prompt and completion token counts', async () => {
  const { log, lines } = captureLogger();
  const client = new LlmAbstractionClient(() => adapter('ollama'), undefined, new LlmUsageTracker(fakeStore(), config()));
  await inContext(() => client.generate({ ...input, useCase: 'predict' }), log);
  const succeeded = lines.map((l) => JSON.parse(l)).find((l) => l.event === 'llm_call_succeeded');
  assert.deepEqual(succeeded?.tokens, { prompt: 1000, completion: 500 });
});

// ── 予算と価格表 ────────────────────────────────────────────────────────────

test('budget: under 75% gives no warning, 75% or more gives the highest scope', async () => {
  const run = async (totals: CostTotals) => {
    const tracker = new LlmUsageTracker(fakeStore(totals), config({ budgetDailyUsd: 10, budgetMonthlyUsd: 100 }));
    const client = new LlmAbstractionClient(() => adapter('openai'), undefined, tracker);
    let report: LlmUsageReport | undefined;
    await inContext(() => client.generate({ ...input, useCase: 'predict', onUsage: (r) => (report = r) }));
    return report?.budgetWarning;
  };
  assert.equal(await run({ dailyUsd: 7.4, monthlyUsd: 10 }), undefined);
  assert.deepEqual(await run({ dailyUsd: 7.5, monthlyUsd: 10 }), { scope: 'daily', ratio: 0.75 });
  assert.deepEqual(await run({ dailyUsd: 8, monthlyUsd: 95 }), { scope: 'monthly', ratio: 0.95 });
});

test('budget: at 100% the cloud call is not made, a blocked row is written and 429 is thrown', async () => {
  for (const totals of [
    { dailyUsd: 10, monthlyUsd: 10 },
    { dailyUsd: 1, monthlyUsd: 100 },
  ]) {
    const store = fakeStore(totals);
    let called = 0;
    const tracker = new LlmUsageTracker(store, config({ budgetDailyUsd: 10, budgetMonthlyUsd: 100 }));
    const client = new LlmAbstractionClient(() => adapter('openai', { onCall: () => called++ }), undefined, tracker);
    await assert.rejects(
      inContext(() => client.generate({ ...input, useCase: 'predict' })),
      (err: unknown) => isLlmUsageBlockedError(err) && err.code === 'LLM_BUDGET_EXCEEDED' && err.status === 429,
    );
    assert.equal(called, 0);
    assert.deepEqual(
      store.rows.map((r) => [r.status, r.estimatedCostUsd]),
      [['blocked', 0]],
    );
  }
});

test('pricing: a cloud model missing from the price list is stopped even without budgets', async () => {
  const store = fakeStore();
  let called = 0;
  const tracker = new LlmUsageTracker(store, config({ pricing: new Map() }));
  const client = new LlmAbstractionClient(() => adapter('anthropic', { onCall: () => called++ }), undefined, tracker);
  await assert.rejects(
    inContext(() => drain(client.generateStream({ ...input, useCase: 'predict_stream' }))),
    (err: unknown) =>
      isLlmUsageBlockedError(err) && err.code === 'LLM_PRICING_MISSING' && err.status === 503 && /LLM_PRICING_JSON/.test(err.message),
  );
  assert.equal(called, 0);
  assert.equal(store.rows[0]?.status, 'blocked');
});

test('local backends are never stopped by budget or price list', async () => {
  const store = fakeStore({ dailyUsd: 1e9, monthlyUsd: 1e9 });
  const tracker = new LlmUsageTracker(store, config({ pricing: new Map(), budgetDailyUsd: 1, budgetMonthlyUsd: 1 }));
  for (const backend of ['ollama', 'vllm']) {
    const client = new LlmAbstractionClient(() => adapter(backend), undefined, tracker);
    assert.equal(await inContext(() => client.generate({ ...input, useCase: 'predict' })), '答え');
  }
});

// ── 本文が出ない ──────────────────────────────────────────────────────────

test('neither the usage rows nor the logs contain prompt or output text', async () => {
  const PROMPT = 'PROMPT-MARKER-秘密の質問';
  const OUTPUT = 'OUTPUT-MARKER-秘密の答え';
  const store = fakeStore({ dailyUsd: 9, monthlyUsd: 90 });
  const tracker = new LlmUsageTracker(store, config({ budgetDailyUsd: 10, budgetMonthlyUsd: 100 }));
  const { log, lines } = captureLogger();
  const msgs = [
    { role: 'system' as const, content: `system ${PROMPT}` },
    { role: 'user' as const, content: PROMPT },
  ];
  const reports: LlmUsageReport[] = [];

  const plain = new LlmAbstractionClient(() => adapter('openai', { text: OUTPUT }), undefined, tracker);
  const out1 = await inContext(
    () => plain.generate({ ...input, messages: msgs, useCase: 'predict', onUsage: (r) => reports.push(r) }),
    log,
  );
  const streaming = new LlmAbstractionClient(
    () =>
      adapter('openai', {
        chunks: [
          { type: 'text_delta', text: OUTPUT },
          { type: 'usage', usage: { promptTokens: 5, completionTokens: 6, totalTokens: 11, estimatedCostUsd: 0 } },
        ],
      }),
    undefined,
    tracker,
  );
  const out2 = await inContext(
    () => drain(streaming.generateStream({ ...input, messages: msgs, useCase: 'predict_stream', onUsage: (r) => reports.push(r) })),
    log,
  );
  // 本文は応答には出ている（＝下の検査が素通りではない）。
  assert.equal(out1, OUTPUT);
  assert.equal(out2, OUTPUT);
  const logText = lines.join('');
  assert.match(logText, /llm_call_succeeded/); // ログを捕まえられていること
  assert.equal(store.rows.length, 2);
  for (const text of [JSON.stringify(store.rows), JSON.stringify(reports), logText]) {
    assert.ok(!text.includes('PROMPT-MARKER'), 'prompt text leaked');
    assert.ok(!text.includes('OUTPUT-MARKER'), 'output text leaked');
  }
});

// ── usage が届かなかった cloud の呼び出しの見積もり ────────────────────────

const LONG = [
  { role: 'system' as const, content: 'あいうえお' },
  { role: 'user' as const, content: 'PROMPT-MARKER' },
];
// 5 文字 ＋ 13 文字。
const LONG_CHARS = 18;

function estimatedLogs(lines: string[]) {
  return lines
    .map((l) => JSON.parse(l) as { event?: string; tokens_estimated?: boolean })
    .filter((l) => l.event === 'llm_call_aborted' || l.event === 'llm_call_failed');
}

test('estimate: a cloud stream cut by the caller counts input and sent characters toward the budget', async () => {
  const store = fakeStore();
  const { log, lines } = captureLogger();
  const chunks: ChatChunk[] = [
    { type: 'text_delta', text: 'OUTPUT-MARKER' },
    { type: 'text_delta', text: 'まだ' },
    { type: 'usage', usage: { promptTokens: 1, completionTokens: 2, totalTokens: 3, estimatedCostUsd: 0 } },
  ];
  const client = new LlmAbstractionClient(() => adapter('openai', { chunks }), undefined, new LlmUsageTracker(store, config()));
  await inContext(async () => {
    for await (const _ of client.generateStream({ ...input, messages: LONG, useCase: 'predict_stream' })) {
      break;
    }
  }, log);
  const row = store.rows[0];
  assert.equal(row?.status, 'aborted');
  assert.equal(row?.promptTokens, LONG_CHARS);
  assert.equal(row?.completionTokens, 'OUTPUT-MARKER'.length);
  assert.ok((row?.estimatedCostUsd ?? 0) > 0);
  assert.equal(row?.estimatedCostUsd, estimateCostUsd({ inputUsdPerMTok: 0.4, outputUsdPerMTok: 1.6 }, LONG_CHARS, 13));
  assert.deepEqual(
    estimatedLogs(lines).map((l) => [l.event, l.tokens_estimated]),
    [['llm_call_aborted', true]],
  );
  for (const text of [JSON.stringify(store.rows), lines.join('')]) {
    assert.ok(!text.includes('PROMPT-MARKER') && !text.includes('OUTPUT-MARKER') && !text.includes('あいうえお'));
  }
});

test('estimate: a cloud stream that fails or is aborted midway counts the characters sent so far', async () => {
  const store = fakeStore();
  const { log, lines } = captureLogger();
  for (const error of [new Error('boom'), new LLMError({ code: 'ABORTED', backend: 'openai', message: 'aborted' })]) {
    const chunks: ChatChunk[] = [
      { type: 'text_delta', text: 'こんにちは' },
      { type: 'error', error } as ChatChunk,
    ];
    const client = new LlmAbstractionClient(() => adapter('openai', { chunks }), undefined, new LlmUsageTracker(store, config()));
    await assert.rejects(inContext(() => drain(client.generateStream({ ...input, messages: LONG, useCase: 'predict_stream' })), log));
  }
  assert.deepEqual(
    store.rows.map((r) => [r.status, r.promptTokens, r.completionTokens]),
    [
      ['failed', LONG_CHARS, 5],
      ['aborted', LONG_CHARS, 5],
    ],
  );
  assert.ok(store.rows.every((r) => r.estimatedCostUsd > 0));
  assert.deepEqual(
    estimatedLogs(lines).map((l) => [l.event, l.tokens_estimated]),
    [
      ['llm_call_failed', true],
      ['llm_call_aborted', true],
    ],
  );
  assert.ok(!lines.join('').includes('PROMPT-MARKER'));
});

test('estimate: a failed or aborted cloud generate counts the input characters (output 0)', async () => {
  const store = fakeStore();
  const { log, lines } = captureLogger();
  const tracker = new LlmUsageTracker(store, config());
  for (const error of [new Error('boom'), new LLMError({ code: 'ABORTED', backend: 'openai', message: 'aborted' })]) {
    const client = new LlmAbstractionClient(() => adapter('openai', { error }), undefined, tracker);
    await assert.rejects(inContext(() => client.generate({ ...input, messages: LONG, useCase: 'predict' }), log));
  }
  assert.deepEqual(
    store.rows.map((r) => [r.status, r.promptTokens, r.completionTokens]),
    [
      ['failed', LONG_CHARS, 0],
      ['aborted', LONG_CHARS, 0],
    ],
  );
  assert.ok(store.rows.every((r) => r.estimatedCostUsd > 0));
  assert.deepEqual(
    estimatedLogs(lines).map((l) => [l.event, l.tokens_estimated]),
    [
      ['llm_call_failed', true],
      ['llm_call_aborted', true],
    ],
  );
  assert.ok(!lines.join('').includes('PROMPT-MARKER'));
});

test('estimate: local backends stay at 0 tokens without tokens_estimated', async () => {
  const store = fakeStore();
  const { log, lines } = captureLogger();
  const tracker = new LlmUsageTracker(store, config());
  const failing = new LlmAbstractionClient(() => adapter('ollama', { error: new Error('boom') }), undefined, tracker);
  await assert.rejects(inContext(() => failing.generate({ ...input, messages: LONG, useCase: 'predict' }), log));
  const streaming = new LlmAbstractionClient(
    () => adapter('vllm', { chunks: [{ type: 'text_delta', text: 'こんにちは' }, { type: 'text_delta', text: 'x' }] }),
    undefined,
    tracker,
  );
  await inContext(async () => {
    for await (const _ of streaming.generateStream({ ...input, messages: LONG, useCase: 'predict_stream' })) {
      break;
    }
  }, log);
  assert.deepEqual(
    store.rows.map((r) => [r.status, r.promptTokens, r.completionTokens, r.estimatedCostUsd]),
    [
      ['failed', 0, 0, 0],
      ['aborted', 0, 0, 0],
    ],
  );
  const events = estimatedLogs(lines);
  assert.equal(events.length, 2);
  assert.ok(events.every((l) => l.tokens_estimated === undefined));
});

test('estimate: a cloud stream that delivered usage before being cut keeps the reported counts', async () => {
  const store = fakeStore();
  const { log, lines } = captureLogger();
  const chunks: ChatChunk[] = [
    { type: 'text_delta', text: 'a' },
    { type: 'usage', usage: { promptTokens: 7, completionTokens: 8, totalTokens: 15, estimatedCostUsd: 0 } },
    { type: 'error', error: new Error('late') } as ChatChunk,
  ];
  const client = new LlmAbstractionClient(() => adapter('openai', { chunks }), undefined, new LlmUsageTracker(store, config()));
  await assert.rejects(inContext(() => drain(client.generateStream({ ...input, messages: LONG, useCase: 'predict_stream' })), log));
  assert.deepEqual(
    store.rows.map((r) => [r.status, r.promptTokens, r.completionTokens]),
    [['failed', 7, 8]],
  );
  assert.equal(estimatedLogs(lines)[0]?.tokens_estimated, undefined);
});

/** 本物の PNG の先頭（magic ＋ IHDR）。添付の層は中身で形式を判定する。 */
function pngBase64(): string {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  b.set([0, 0, 0, 13], 8);
  b.set([0x49, 0x48, 0x44, 0x52], 12);
  const v = new DataView(b.buffer);
  v.setUint32(16, 8);
  v.setUint32(20, 8);
  return Buffer.from(b).toString('base64');
}

test('estimate: each image sent to a cloud model adds 1,600 tokens to the input; local stays 0', async () => {
  assert.equal(ESTIMATED_TOKENS_PER_IMAGE, 1600);
  const store = fakeStore();
  const tracker = new LlmUsageTracker(store, config());
  const image = { type: 'image' as const, name: 'shot.png', source: { type: 'base64' as const, mediaType: 'image/png', data: pngBase64() } };
  const messages = [{ role: 'user' as const, content: 'これは何？', extraData: [image] }];
  for (const backend of ['openai', 'ollama']) {
    let captured: ChatInput | undefined;
    const imageAdapter: LLMAdapter = {
      ...adapter(backend, { chunks: [{ type: 'text_delta', text: 'ねこ' }, { type: 'text_delta', text: 'です' }] }),
      supportsImages: true,
      chatStream(i: ChatInput) {
        captured = i;
        return adapter(backend, { chunks: [{ type: 'text_delta', text: 'ねこ' }, { type: 'text_delta', text: 'です' }] }).chatStream(i);
      },
    };
    const client = new LlmAbstractionClient(() => imageAdapter, undefined, tracker);
    await inContext(async () => {
      for await (const _ of client.generateStream({ ...input, messages, useCase: 'predict_stream' })) {
        break;
      }
    });
    const blocks = captured?.messages[0]?.content;
    assert.ok(Array.isArray(blocks), 'the image is sent as a content block');
    if (backend === 'openai') {
      let textChars = 0;
      for (const b of blocks) {
        if (b.type === 'text') {
          textChars += [...b.text].length;
        }
      }
      assert.equal(blocks.filter((b) => b.type === 'image').length, 1);
      assert.equal(store.rows.at(-1)?.promptTokens, textChars + 1600);
      assert.equal(store.rows.at(-1)?.completionTokens, 2);
    } else {
      assert.equal(store.rows.at(-1)?.promptTokens, 0);
      assert.equal(store.rows.at(-1)?.estimatedCostUsd, 0);
    }
    assert.equal(store.rows.at(-1)?.status, 'aborted');
  }
});
