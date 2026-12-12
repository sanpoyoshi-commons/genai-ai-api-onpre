import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { USER_GROUP } from '../../src/lib/auth/groups.js';
import { errorHandler } from '../../src/lib/http/createApiHandler.js';
import type { LawReportPipeline } from '../../src/lib/lawRag/lawReportPipeline.js';
import { requestContext } from '../../src/middleware/requestContext.js';
import { createLawRagRouter } from '../../src/routes/lawRag/index.js';
import { LAW_QUESTION_MAX } from '../../src/routes/lawRag/schemas.js';

/** パイプラインに渡った質問文を記録するだけの fake（法令データ・LLM は使わない）。 */
const received: string[] = [];
const fakePipeline = {
  async generateReport(query: string) {
    received.push(query);
    return { report: '# 回答' };
  },
} as unknown as LawReportPipeline;

let server: Server | undefined;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => {
    req.auth = { userId: 'u1', groups: [USER_GROUP], claims: {} };
    next();
  });
  app.use('/api', createLawRagRouter({ pipeline: fakePipeline }));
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
  received.length = 0;
  delete process.env.MODEL_IDS;
});

async function query(question: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/api/law-rag/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ inputs: { question } }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('law-rag/query: 上限ちょうどの長さの質問は受け付けてパイプラインへ渡す', async () => {
  const question = '民'.repeat(LAW_QUESTION_MAX);
  const res = await query(question);
  assert.equal(res.status, 200);
  assert.deepEqual(received, [question]);
});

test('law-rag/query: 上限を 1 文字超える質問は 400 で断り、パイプラインを呼ばない', async () => {
  const res = await query('民'.repeat(LAW_QUESTION_MAX + 1));
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'question is too long' });
  assert.equal(received.length, 0);
});

test('law-rag/query: 漢字 32,000 文字の質問は 400 で断り、パイプラインを呼ばない', async () => {
  const res = await query(`${'法'.repeat(31_999)}一`);
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'question is too long' });
  assert.equal(received.length, 0);
});

test('law-rag/query: 空の質問はこれまでどおり 400', async () => {
  const res = await query('');
  assert.equal(res.status, 400);
  assert.deepEqual(res.body, { error: 'question is required' });
});
