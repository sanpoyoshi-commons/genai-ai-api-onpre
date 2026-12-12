import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JudgeError } from '../../../src/lib/judge/errors.js';
import type { JudgeLlmClient } from '../../../src/lib/judge/ollamaNativeClient.js';
import { UsageRecordingJudgeClient } from '../../../src/lib/judge/usageRecordingClient.js';
import { LlmUsageTracker } from '../../../src/lib/llm/usage/tracker.js';
import { runWithRequestContext } from '../../../src/middleware/requestContext.js';
import type { LlmUsageRow, LlmUsageStore } from '../../../src/repositories/llmUsageRepository.js';

function store() {
  const rows: LlmUsageRow[] = [];
  const s: LlmUsageStore = {
    async insert(row) {
      rows.push(row);
    },
    async costTotals() {
      return { dailyUsd: 0, monthlyUsd: 0 };
    },
  };
  return { s, rows };
}

const prompt = { system: 'SYSTEM-MARKER', user: 'STATE-MARKER' };

test('judge: records prompt_eval_count and eval_count as a local, zero-cost row', async () => {
  const { s, rows } = store();
  const inner: JudgeLlmClient = {
    async nextTokenLogprobs() {
      return { model: 'gemma4:e2b', candidates: [], promptEvalCount: 321, evalCount: 1 };
    },
  };
  const client = new UsageRecordingJudgeClient(inner, new LlmUsageTracker(s, { pricing: new Map(), timeZone: 'UTC' }));
  await runWithRequestContext({ requestId: 'req-j', userId: 'u-j' }, () => client.nextTokenLogprobs(prompt, 'm', 5));
  assert.equal(rows.length, 1);
  assert.deepEqual(
    { ...rows[0], latencyMs: 0 },
    {
      userId: 'u-j',
      useCase: 'judge',
      backend: 'ollama',
      model: 'gemma4:e2b',
      promptTokens: 321,
      completionTokens: 1,
      latencyMs: 0,
      estimatedCostUsd: 0,
      status: 'succeeded',
      requestId: 'req-j',
    },
  );
  assert.ok(!JSON.stringify(rows).includes('MARKER'));
});

test('judge: client abort is recorded as aborted, other errors as failed', async () => {
  const { s, rows } = store();
  const tracker = new LlmUsageTracker(s, { pricing: new Map(), timeZone: 'UTC' });
  for (const err of [new JudgeError('client_abort', 'aborted'), new JudgeError('timeout', 'slow')]) {
    const inner: JudgeLlmClient = {
      async nextTokenLogprobs() {
        throw err;
      },
    };
    const client = new UsageRecordingJudgeClient(inner, tracker);
    await assert.rejects(runWithRequestContext({ requestId: 'r' }, () => client.nextTokenLogprobs(prompt, 'm', 5)), err);
  }
  assert.deepEqual(
    rows.map((r) => r.status),
    ['aborted', 'failed'],
  );
});
