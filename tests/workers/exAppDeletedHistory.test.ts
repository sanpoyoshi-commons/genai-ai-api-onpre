import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { ExAppExecConfig } from '../../src/lib/exapp/config.js';
import { createExAppInvoker } from '../../src/lib/exapp/exAppInvoker.js';
import { encodeJobMessage } from '../../src/lib/exapp/jobMessage.js';
import type { ExAppQueue, ReceivedJob } from '../../src/lib/queue/exAppQueue.js';
import { InvokeHistoryRepository } from '../../src/repositories/invokeHistoryRepository.js';
import { runPollExAppStatus } from '../../src/workers/pollExAppStatus.js';
import { createExAppJobProcessor } from '../../src/workers/processExAppJob.js';

/**
 * 実行中の履歴が消えたジョブが、待ち行列から消えることを確かめる。本物の InvokeHistoryRepository・invoker・
 * processor・受信ループをつなぎ、DB・待ち行列・ストレージ・外部アプリだけを偽物にする。
 */

const message = { teamId: 'team-A', exAppId: 'app-1', userId: 'user-1', createdDate: '2026-12-01T00:00:00.123Z' };
const createdMs = new Date(message.createdDate).getTime();

interface Row {
  status: string;
  outputs: unknown;
  statusUrl: string | null;
}

interface KeyWhere {
  teamId: string;
  exAppId: string;
  userId: string;
  createdDate: Date;
  status?: string;
}

function rowId(k: KeyWhere): string {
  return `${k.teamId}|${k.exAppId}|${k.userId}|${k.createdDate.getTime()}`;
}

/** 履歴の表を Map で持つ偽の Prisma。update は行が無いと P2025 を投げる（@prisma/client と同じ）。 */
function makeDb() {
  const rows = new Map<string, Row>();
  const prisma = {
    invokeExAppHistory: {
      async findUnique(args: { where: { teamId_exAppId_userId_createdDate: KeyWhere } }) {
        const row = rows.get(rowId(args.where.teamId_exAppId_userId_createdDate));
        return row ? { inputs: { q: 'hi' }, statusUrl: row.statusUrl, externalRequestId: null, status: row.status } : null;
      },
      async update(args: { where: { teamId_exAppId_userId_createdDate: KeyWhere }; data: Partial<Row> }) {
        const row = rows.get(rowId(args.where.teamId_exAppId_userId_createdDate));
        if (!row) {
          throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
        }
        Object.assign(row, args.data);
        return row;
      },
      async updateMany(args: { where: KeyWhere; data: Partial<Row> }) {
        const row = rows.get(rowId(args.where));
        if (!row || (args.where.status !== undefined && row.status !== args.where.status)) {
          return { count: 0 };
        }
        Object.assign(row, args.data);
        return { count: 1 };
      },
      async deleteMany(args: { where: KeyWhere }) {
        return { count: rows.delete(rowId(args.where)) ? 1 : 0 };
      },
    },
  };
  rows.set(rowId({ ...message, createdDate: new Date(message.createdDate) }), {
    status: 'running',
    outputs: null,
    statusUrl: null,
  });
  return { rows, prisma: prisma as unknown as PrismaClient };
}

/** 同じメッセージを、受信回数を増やしながら配り直す偽の待ち行列。完了か受信の上限で止まる。 */
function makeQueue(maxReceives: number) {
  const state = { receives: 0, completed: 0, deferred: [] as number[] };
  const queue = {
    async receiveJob(): Promise<ReceivedJob | null> {
      state.receives += 1;
      return { messageId: 'm-1', receiptHandle: `r-${state.receives}`, body: encodeJobMessage(message), receiveCount: state.receives };
    },
    async completeJob() {
      state.completed += 1;
    },
    async deferJob(_handle: string, seconds: number) {
      state.deferred.push(seconds);
    },
  };
  const shouldStop = () => state.completed > 0 || state.receives >= maxReceives;
  return { state, queue: queue as unknown as ExAppQueue, shouldStop };
}

const config: ExAppExecConfig = {
  allowPrivateEndpoints: true,
  endpointAllowlist: ['echo-app'],
  invokableHostnames: [],
  httpTimeoutMs: 5000,
  maxResponseBytes: 32 * 1024 * 1024,
  artifactThresholdBytes: 10_240,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(opts: { fetchImpl: (url: string, histories: InvokeHistoryRepository) => Promise<Response>; maxReceiveCount?: number }) {
  const db = makeDb();
  const histories = new InvokeHistoryRepository(db.prisma);
  const objects = new Set<string>();
  const storage = {
    async putObject(bucket: string, key: string) {
      objects.add(`${bucket}/${key}`);
    },
    async deleteObject(bucket: string, key: string) {
      objects.delete(`${bucket}/${key}`);
    },
  };
  let fetched = 0;
  const checkStatus = createExAppInvoker({
    exApps: { async findEndpoint() { return 'http://echo-app:3000/run'; } },
    apiKeys: { async getApiKey() { return null; } },
    histories,
    storage,
    artifactsBucket: 'artifacts',
    config,
    log: { info() {}, warn() {} },
    fetchFn: async (input: string | URL | Request) => {
      fetched += 1;
      return opts.fetchImpl(typeof input === 'string' ? input : input.toString(), histories);
    },
  });
  const processJob = createExAppJobProcessor({
    histories,
    checkStatus,
    artifacts: { storage, bucket: 'artifacts' },
    ...(opts.maxReceiveCount !== undefined ? { maxReceiveCount: opts.maxReceiveCount } : {}),
  });
  const deleteHistory = () => histories.deleteByKey(message.teamId, message.exAppId, message.userId, String(createdMs));
  return { db, histories, objects, processJob, deleteHistory, fetchedCount: () => fetched };
}

async function run(processJob: ReturnType<typeof createExAppJobProcessor>, maxReceives: number) {
  const q = makeQueue(maxReceives);
  await runPollExAppStatus(q.queue, processJob, { shouldStop: q.shouldStop, waitTimeSeconds: 0 });
  return q.state;
}

test('受信の前に履歴を消したジョブは、次の受信で待ち行列から消える', async () => {
  const s = setup({ fetchImpl: async () => json(200, { outputs: 'ok' }) });
  await s.deleteHistory();

  const state = await run(s.processJob, 5);
  assert.equal(state.receives, 1);
  assert.equal(state.completed, 1);
  assert.deepEqual(state.deferred, []);
  assert.equal(s.fetchedCount(), 0);
});

test('同期の呼び出しの最中に履歴を消したら、ジョブは消え、書いた成果物も残らない', async () => {
  const s = setup({
    fetchImpl: async () => {
      await s.deleteHistory();
      return json(200, { outputs: 'ok', artifacts: [{ display_name: 'a.txt', contents: 'ZHVtbXk=' }] });
    },
  });

  const state = await run(s.processJob, 5);
  assert.equal(state.completed, 1);
  assert.equal(state.receives, 1);
  assert.deepEqual([...s.objects], []);
});

test('非同期の受け付けのあとに履歴を消したら、次の受信で待ち行列から消える', async () => {
  const s = setup({
    fetchImpl: async () => json(202, { status_url: 'http://echo-app:3000/status/1', request_id: 'req-1' }),
  });
  // 受信 1 回目で 202 を受け、2 回目の受信の前に消す。
  const q = makeQueue(5);
  let deleted = false;
  const processJob = async (job: ReceivedJob) => {
    if (job.receiveCount === 2 && !deleted) {
      deleted = true;
      await s.deleteHistory();
    }
    return s.processJob(job);
  };
  await runPollExAppStatus(q.queue, processJob, { shouldStop: q.shouldStop, waitTimeSeconds: 0 });
  assert.equal(q.state.receives, 2);
  assert.equal(q.state.completed, 1);
  assert.deepEqual(q.state.deferred, [30]);
  assert.equal(s.fetchedCount(), 1);
});

test('非同期の受け付けの最中に履歴を消しても、次の受信で待ち行列から消える', async () => {
  const s = setup({
    fetchImpl: async () => {
      await s.deleteHistory();
      return json(202, { status_url: 'http://echo-app:3000/status/1' });
    },
  });

  const state = await run(s.processJob, 5);
  // 1 回目は status_url を保存できずに再試行、2 回目で履歴が無いことを見て終える。
  assert.equal(state.receives, 2);
  assert.equal(state.completed, 1);
  assert.equal(s.fetchedCount(), 1);
});

test('履歴がある通常のジョブは、これまでどおり success で完了する', async () => {
  const s = setup({ fetchImpl: async () => json(200, { outputs: 'hello' }) });

  const state = await run(s.processJob, 5);
  assert.equal(state.completed, 1);
  const row = [...s.db.rows.values()][0];
  assert.equal(row?.status, 'success');
  assert.equal(row?.outputs, 'hello');
});

test('終わらない非同期のジョブは、受信回数の上限を超えたところで error になり待ち行列から消える', async () => {
  const s = setup({
    maxReceiveCount: 3,
    fetchImpl: async (url) =>
      url.endsWith('/run') ? json(202, { status_url: 'http://echo-app:3000/status/1' }) : json(200, { status: 'PENDING' }),
  });

  const state = await run(s.processJob, 10);
  assert.equal(state.receives, 4);
  assert.equal(state.completed, 1);
  assert.deepEqual(state.deferred, [30, 30, 30]);
  assert.equal(s.fetchedCount(), 3);
  const row = [...s.db.rows.values()][0];
  assert.equal(row?.status, 'error');
  assert.deepEqual(row?.outputs, { error: { message: 'gave up after 3 receives' } });
});

test('失敗し続けるジョブも、受信回数の上限を超えたところで待ち行列から消える', async () => {
  const s = setup({
    maxReceiveCount: 2,
    fetchImpl: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  });

  const state = await run(s.processJob, 10);
  assert.equal(state.receives, 3);
  assert.equal(state.completed, 1);
  assert.equal([...s.db.rows.values()][0]?.status, 'error');
});

test('毎回ジョブの期限を過ぎるジョブも、受信回数の上限を超えたところで待ち行列から消える', async () => {
  const db = makeDb();
  const histories = new InvokeHistoryRepository(db.prisma);
  // 外部への呼び出しが終わらない（期限の signal で中断されるまで待つ）。
  const checkStatus = (_m: unknown, _j: ReceivedJob, signal?: AbortSignal) =>
    new Promise<never>((_, reject) => {
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const processJob = createExAppJobProcessor({ histories, checkStatus, maxReceiveCount: 2 });

  const q = makeQueue(10);
  await runPollExAppStatus(q.queue, processJob, { shouldStop: q.shouldStop, waitTimeSeconds: 0, jobTimeoutMs: 20 });
  assert.equal(q.state.receives, 3);
  assert.equal(q.state.completed, 1);
  assert.deepEqual(q.state.deferred, [30, 30]);
  assert.equal([...db.rows.values()][0]?.status, 'error');
});
