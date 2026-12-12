import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createExAppInvoker } from '../../src/lib/exapp/exAppInvoker.js';
import { encodeJobMessage } from '../../src/lib/exapp/jobMessage.js';
import type { ReceivedJob } from '../../src/lib/queue/exAppQueue.js';
import type { ExecutionContext } from '../../src/repositories/invokeHistoryRepository.js';
import { createExAppJobProcessor } from '../../src/workers/processExAppJob.js';
import { type JobProcessor, runPollExAppStatus } from '../../src/workers/pollExAppStatus.js';

/** 渡したジョブを順に 1 件ずつ返し、完了・再配信の記録を取る偽のキュー。 */
function fakeQueue(jobs: ReceivedJob[]) {
  const pending = [...jobs];
  const completed: string[] = [];
  const deferred: string[] = [];
  return {
    completed,
    deferred,
    remaining: () => pending.length,
    queue: {
      async receiveJob(): Promise<ReceivedJob | null> {
        return pending.shift() ?? null;
      },
      async completeJob(receiptHandle: string): Promise<void> {
        completed.push(receiptHandle);
      },
      async deferJob(receiptHandle: string): Promise<void> {
        deferred.push(receiptHandle);
      },
    },
  };
}

function jobFor(teamId: string): ReceivedJob {
  const body = encodeJobMessage({ teamId, exAppId: 'a1', userId: 'u1', createdDate: '2026-06-02T00:00:00.000Z' });
  return { messageId: `m-${teamId}`, receiptHandle: `r-${teamId}`, body, receiveCount: 1 };
}

test('a job that never settles is cut off by jobTimeoutMs and the next job runs', async () => {
  const q = fakeQueue([jobFor('team-a'), jobFor('team-b')]);
  const startedAt: Record<string, number> = {};
  let abortedA = false;
  const processJob: JobProcessor = async (job, signal) => {
    startedAt[job.receiptHandle] = Date.now();
    if (job.receiptHandle === 'r-team-a') {
      signal?.addEventListener('abort', () => {
        abortedA = true;
      });
      // signal を見ずに止まり続ける処理でも、ループは先へ進む。
      return new Promise(() => undefined);
    }
    return { completed: true };
  };

  const started = Date.now();
  await runPollExAppStatus(q.queue, processJob, {
    waitTimeSeconds: 0,
    jobTimeoutMs: 200,
    shouldStop: () => q.remaining() === 0 && q.completed.length + q.deferred.length >= 2,
  });

  const waitedB = (startedAt['r-team-b'] ?? Number.POSITIVE_INFINITY) - started;
  assert.ok(waitedB >= 150 && waitedB < 800, `team-b waited ${waitedB}ms`);
  assert.equal(abortedA, true);
  // 期限切れは削除せず再配信（再試行）に回す。
  assert.deepEqual(q.deferred, ['r-team-a']);
  assert.deepEqual(q.completed, ['r-team-b']);
});

test('a slow body from one team does not hold up the next team (real invoker over loopback)', async () => {
  // チーム A の宛先：ヘッダーはすぐ返し、本文を 1 バイトずつ送り続ける。チーム B の宛先：すぐ返す。
  const server: Server = createServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.flushHeaders();
      const timer = setInterval(() => res.write(' '), 20);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ outputs: 'fast' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const ctx = (): ExecutionContext => ({ inputs: {}, statusUrl: null, externalRequestId: null, status: 'running' });
    const updated: { teamId: string; at: number }[] = [];
    const checkStatus = createExAppInvoker({
      exApps: { async findEndpoint(teamId) { return teamId === 'team-a' ? `${base}/slow` : `${base}/fast`; } },
      apiKeys: { async getApiKey() { return null; } },
      histories: { async findExecution() { return ctx(); }, async saveExternalState() {} },
      storage: { async putObject() {} },
      artifactsBucket: undefined,
      config: {
        allowPrivateEndpoints: true,
        endpointAllowlist: ['127.0.0.1'],
        invokableHostnames: [],
        httpTimeoutMs: 300,
        maxResponseBytes: 1024 * 1024,
        artifactThresholdBytes: 10_240,
      },
    });
    const processJob = createExAppJobProcessor({
      histories: {
        async updateResult(key) {
          updated.push({ teamId: key.teamId, at: Date.now() });
          return true;
        },
        async failIfRunning() {
          return true;
        },
      },
      checkStatus,
    });

    const q = fakeQueue([jobFor('team-a'), jobFor('team-b')]);
    const started = Date.now();
    await runPollExAppStatus(q.queue, processJob, {
      waitTimeSeconds: 0,
      jobTimeoutMs: 300 + 1000,
      shouldStop: () => q.remaining() === 0 && q.completed.length + q.deferred.length >= 2,
    });

    // チーム A は全体の期限で打ち切られて再配信に回り、チーム B はその直後に終わる。
    assert.deepEqual(q.deferred, ['r-team-a']);
    assert.deepEqual(q.completed, ['r-team-b']);
    const doneB = (updated.find((u) => u.teamId === 'team-b')?.at ?? Number.POSITIVE_INFINITY) - started;
    assert.ok(doneB < 1000, `team-b finished after ${doneB}ms`);
    assert.equal(updated.some((u) => u.teamId === 'team-a'), false);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('without jobTimeoutMs the processor is called without a signal', async () => {
  const q = fakeQueue([jobFor('team-a')]);
  let received: AbortSignal | undefined | 'unset' = 'unset';
  await runPollExAppStatus(
    q.queue,
    async (_job, signal) => {
      received = signal;
      return { completed: true };
    },
    { waitTimeSeconds: 0, shouldStop: () => q.completed.length >= 1 },
  );
  assert.equal(received, undefined);
});
