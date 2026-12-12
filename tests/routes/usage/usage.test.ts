import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import type { AuthContext } from '../../../src/lib/auth/context.js';
import { USER_GROUP } from '../../../src/lib/auth/groups.js';
import { errorHandler } from '../../../src/lib/http/createApiHandler.js';
import { requestContext } from '../../../src/middleware/requestContext.js';
import type { LlmUsageAggregateRow, LlmUsageQuery } from '../../../src/repositories/llmUsageRepository.js';
import { createUsageRouter } from '../../../src/routes/usage/index.js';

// 利用者ごとの行を持つ fake。aggregate は本人の行だけを返す（本物は WHERE user_id で絞る）。
const rowsByUser = new Map<string, LlmUsageAggregateRow[]>();
const calls: Array<{ userId: string; from: string; to: string; timeZone: string }> = [];
const fakeUsage: LlmUsageQuery = {
  async aggregate(userId, from, to, timeZone) {
    calls.push({ userId, from, to, timeZone });
    return rowsByUser.get(userId) ?? [];
  },
};

const row = (over: Partial<LlmUsageAggregateRow>): LlmUsageAggregateRow => ({
  date: '2026-12-05',
  model: 'gemma4:e2b',
  useCase: 'predict_stream',
  calls: 2,
  failedCalls: 0,
  blockedCalls: 0,
  abortedCalls: 0,
  promptTokens: 100,
  completionTokens: 200,
  avgLatencySec: 1.5,
  estimatedCostUsd: 0,
  ...over,
});

let server: Server | undefined;
let baseUrl: string;
let currentAuth: AuthContext;

before(async () => {
  const app = express();
  app.use(requestContext);
  app.use((req, _res, next) => {
    req.auth = currentAuth;
    next();
  });
  app.use('/api', createUsageRouter({ usage: fakeUsage, timeZone: 'Asia/Tokyo' }));
  app.use(errorHandler);
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server?.address();
      baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
      resolve();
    });
  });
});

after(() => server?.close());

beforeEach(() => {
  rowsByUser.clear();
  calls.length = 0;
  currentAuth = { userId: 'u1', groups: [USER_GROUP], claims: {} };
});

const get = (qs: string) => fetch(`${baseUrl}/api/usage${qs}`);

test('usage: 本人の行を日別・モデル別・use_case 別に返し、合計を添える', async () => {
  rowsByUser.set('u1', [
    row({}),
    row({ date: '2026-12-06', model: 'gpt-test', useCase: 'rag', calls: 1, failedCalls: 1, avgLatencySec: 3, estimatedCostUsd: 0.25 }),
  ]);
  rowsByUser.set('u2', [row({ calls: 99 })]);
  const res = await get('?from=2026-12-01&to=2026-12-06');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.from, '2026-12-01');
  assert.equal(body.to, '2026-12-06');
  assert.equal(body.timeZone, 'Asia/Tokyo');
  assert.equal(body.rows.length, 2);
  assert.deepEqual(body.totals, {
    calls: 3,
    failedCalls: 1,
    blockedCalls: 0,
    abortedCalls: 0,
    promptTokens: 200,
    completionTokens: 400,
    avgLatencySec: (1.5 * 2 + 3) / 3,
    estimatedCostUsd: 0.25,
  });
  // 本人の userId だけで引く（他人の 99 回は混ざらない）。
  assert.deepEqual(calls, [{ userId: 'u1', from: '2026-12-01', to: '2026-12-06', timeZone: 'Asia/Tokyo' }]);
});

test('usage: 他の利用者には自分の行が見えない', async () => {
  rowsByUser.set('u1', [row({})]);
  currentAuth = { userId: 'u2', groups: [USER_GROUP], claims: {} };
  const body = await (await get('?from=2026-12-01&to=2026-12-06')).json();
  assert.deepEqual(body.rows, []);
  assert.equal(body.totals.calls, 0);
  assert.equal(calls[0]?.userId, 'u2');
});

test('usage: 期間は 92 日まで（from と to を含む）', async () => {
  assert.equal((await get('?from=2026-01-01&to=2026-04-02')).status, 200); // 92 日
  assert.equal((await get('?from=2026-01-01&to=2026-04-03')).status, 400); // 93 日
});

test('usage: 日付の形・暦にない日・前後の逆転・欠けは 400', async () => {
  for (const qs of [
    '',
    '?from=2026-12-01',
    '?from=2026-12-1&to=2026-12-06',
    '?from=2026-02-30&to=2026-03-01',
    '?from=2026-12-06&to=2026-12-01',
    "?from=2026-12-01'--&to=2026-12-06",
  ]) {
    assert.equal((await get(qs)).status, 400, qs);
  }
  assert.equal(calls.length, 0);
});
