import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { InvokeHistoryRepository } from '../../src/repositories/invokeHistoryRepository.js';

/** putObject / getObject を記録し、置いたものを返すだけの最小ストレージ。 */
function makeFakeStorage() {
  const store = new Map<string, Uint8Array>();
  return {
    puts: [] as { bucket: string; key: string }[],
    gets: [] as { bucket: string; key: string; maxBytes: number }[],
    /** 既にストレージ上にあるオブジェクト（他の利用者のものを含む）を置く。 */
    seed(bucket: string, key: string, value: unknown): void {
      store.set(`${bucket}/${key}`, new Uint8Array(Buffer.from(JSON.stringify(value), 'utf8')));
    },
    async putObject(bucket: string, key: string, body: Uint8Array): Promise<void> {
      this.puts.push({ bucket, key });
      store.set(`${bucket}/${key}`, body);
    },
    async getObject(bucket: string, key: string, maxBytes: number): Promise<Uint8Array> {
      this.gets.push({ bucket, key, maxBytes });
      const v = store.get(`${bucket}/${key}`);
      if (!v) {
        throw new Error(`not found: ${bucket}/${key}`);
      }
      return v;
    },
  };
}

/** create が受けた inputs を捕捉し、findUnique でそれを返す最小 Prisma。 */
function makeFakePrisma(captured: { inputs?: unknown }): PrismaClient {
  const createdDate = new Date('2026-06-02T00:00:00.000Z');
  const fake = {
    invokeExAppHistory: {
      async create(args: { data: { teamId: string; exAppId: string; userId: string; inputs: unknown } }) {
        captured.inputs = args.data.inputs;
        return { teamId: args.data.teamId, exAppId: args.data.exAppId, userId: args.data.userId, createdDate };
      },
      async findUnique() {
        return { inputs: captured.inputs, statusUrl: null, externalRequestId: null, status: 'running' };
      },
    },
  };
  return fake as unknown as PrismaClient;
}

const baseInput = { teamId: 't1', exAppId: 'a1', userId: 'u1', teamNameSnapshot: 'T', exAppNameSnapshot: 'A' };

test('large inputs are offloaded to storage and rehydrated on read', async () => {
  const captured: { inputs?: unknown } = {};
  const storage = makeFakeStorage();
  const repo = new InvokeHistoryRepository(makeFakePrisma(captured), storage, 'artifacts');

  const big = { question: 'x'.repeat(20_000) };
  const key = await repo.create({ ...baseInput, inputs: big });

  // DB 行にはマーカ参照のみが入る。
  assert.equal(storage.puts.length, 1);
  assert.equal(storage.puts[0]?.bucket, 'artifacts');
  assert.match(storage.puts[0]?.key ?? '', /^inputs\/t1\/a1\/u1\//);
  assert.ok(
    captured.inputs && typeof captured.inputs === 'object' && '__inputsRef' in (captured.inputs as object),
    'DB inputs should be an offload marker',
  );

  // 読取（findExecution）で透過復元される。
  const ctx = await repo.findExecution({ teamId: 't1', exAppId: 'a1', userId: 'u1', createdDate: key.createdDate });
  assert.deepEqual(ctx?.inputs, big);
  // 読み戻しは大きさの上限（リクエスト本文の上限の既定と同じ 48MiB）を付けて読む。
  assert.equal(storage.gets[0]?.maxBytes, 50_331_648);
});

test('small inputs are stored inline (no offload)', async () => {
  const captured: { inputs?: unknown } = {};
  const storage = makeFakeStorage();
  const repo = new InvokeHistoryRepository(makeFakePrisma(captured), storage, 'artifacts');

  const small = { question: 'hi' };
  await repo.create({ ...baseInput, inputs: small });

  assert.equal(storage.puts.length, 0);
  assert.deepEqual(captured.inputs, small);
});

test('no storage injected: large inputs stored inline (backward compat)', async () => {
  const captured: { inputs?: unknown } = {};
  const repo = new InvokeHistoryRepository(makeFakePrisma(captured));

  const big = { question: 'x'.repeat(20_000) };
  await repo.create({ ...baseInput, inputs: big });

  assert.deepEqual(captured.inputs, big);
});

// --- 退避マーカの復元範囲 ---------------------------------------------------
//
// inputs は利用者が送った値がそのまま DB に入る（閾値以下なら退避しない）ため、退避マーカの形をした値も
// 保存されうる。復元はその行自身の退避先（退避に使うバケット＋その行の team / exApp / user で作ったキー）に
// 限る。以下は 3 つの読み出し経路（findExecution / findByKey / listByScope）すべてで確かめる（一覧は
// 退避した inputs を読まない。下の「一覧は退避した inputs を読まない」を参照）。

const INPUTS_BUCKET = 'artifacts';
const STORED_DATE = new Date('2026-06-02T00:00:00.000Z');
const ROW_OWNER = { teamId: 't1', exAppId: 'a1', userId: 'u1' };

/** 既に DB にある 1 行を、3 つの読み出し経路すべてに返す最小 Prisma。 */
function makeStoredRowPrisma(storedInputs: unknown): PrismaClient {
  const row = {
    ...ROW_OWNER,
    createdDate: STORED_DATE,
    teamNameSnapshot: 'T',
    exAppNameSnapshot: 'A',
    inputs: storedInputs,
    outputs: null,
    status: 'running',
    statusUrl: null,
    externalRequestId: null,
  };
  const fake = {
    invokeExAppHistory: {
      async findUnique() {
        return row;
      },
      async findMany() {
        return [row];
      },
    },
  };
  return fake as unknown as PrismaClient;
}

/** findExecution / findByKey / listByScope が返す inputs をまとめて採る。 */
async function readInputsEverywhere(repo: InvokeHistoryRepository): Promise<Record<string, unknown>> {
  const execution = await repo.findExecution({ ...ROW_OWNER, createdDate: STORED_DATE });
  const single = await repo.findByKey(
    ROW_OWNER.teamId,
    ROW_OWNER.exAppId,
    ROW_OWNER.userId,
    String(STORED_DATE.getTime()),
  );
  const listed = await repo.listByScope(ROW_OWNER.teamId, ROW_OWNER.exAppId, ROW_OWNER.userId);
  return {
    findExecution: execution?.inputs,
    findByKey: single?.inputs,
    listByScope: listed.data[0]?.inputs,
  };
}

const OTHER_USER_OBJECT = { secret: 'inputs that belong to another user' };

/** その行の退避先ではないマーカ。いずれもストレージを引きに行ってはならない。 */
const foreignRefs: { name: string; bucket: string; key: string }[] = [
  {
    name: 'another bucket',
    bucket: 'other-bucket',
    key: 'inputs/t1/a1/u1/9ad3a0de-1111-4111-8111-111111111111.json',
  },
  {
    name: "another user's key in the offload bucket",
    bucket: INPUTS_BUCKET,
    key: 'inputs/t1/a1/u2/9ad3a0de-2222-4222-8222-222222222222.json',
  },
  {
    name: 'owner prefix followed by traversal',
    bucket: INPUTS_BUCKET,
    key: 'inputs/t1/a1/u1/../../../u2/9ad3a0de-3333-4333-8333-333333333333.json',
  },
  {
    name: 'owner prefix with a key that is not an offload file name',
    bucket: INPUTS_BUCKET,
    key: 'inputs/t1/a1/u1/not-an-offloaded-file.json',
  },
];

for (const ref of foreignRefs) {
  test(`an inputs marker outside the row's own offload key is not fetched: ${ref.name}`, async () => {
    const storage = makeFakeStorage();
    storage.seed(ref.bucket, ref.key, OTHER_USER_OBJECT);
    const marker = { __inputsRef: `s3://${ref.bucket}/${ref.key}` };
    const repo = new InvokeHistoryRepository(makeStoredRowPrisma(marker), storage, INPUTS_BUCKET);

    const read = await readInputsEverywhere(repo);

    assert.deepEqual(storage.gets, [], 'storage must not be read for a marker outside the row own offload key');
    for (const [path, inputs] of Object.entries(read)) {
      assert.deepEqual(inputs, marker, `${path} must return the stored value as-is`);
    }
  });
}

test("an inputs marker pointing at the row's own offload key is restored by the single-row reads", async () => {
  const storage = makeFakeStorage();
  const key = 'inputs/t1/a1/u1/9ad3a0de-4444-4444-8444-444444444444.json';
  const own = { question: 'the row own offloaded inputs' };
  storage.seed(INPUTS_BUCKET, key, own);
  const marker = { __inputsRef: `s3://${INPUTS_BUCKET}/${key}` };
  const repo = new InvokeHistoryRepository(makeStoredRowPrisma(marker), storage, INPUTS_BUCKET);

  const read = await readInputsEverywhere(repo);

  // 単件の読み出し（findExecution / findByKey）だけが復元し、一覧は読まない。
  assert.equal(storage.gets.length, 2, 'only the single-row reads restore the offloaded inputs');
  assert.deepEqual(read.findExecution, own);
  assert.deepEqual(read.findByKey, own);
  assert.deepEqual(read.listByScope, {}, 'the list leaves offloaded inputs out');
});

// --- 一覧は退避した inputs を読まない ----------------------------------------------
//
// 一覧は 1 ページ最大 100 件で、退避した inputs はそれぞれ JSON 本文の上限近くまでありうる。まとめて読むと
// 1 回の GET でメモリを使い切りうるため、一覧ではストレージを読まず、空の inputs と印を返す。

/** 退避済みの行を count 件（新しい順）と、インラインの行を 1 件返す Prisma。findUnique は先頭の行を返す。 */
function makeManyOffloadedRowsPrisma(count: number): {
  prisma: PrismaClient;
  offloadedRows: { createdDate: Date; key: string }[];
} {
  const offloadedRows = Array.from({ length: count }, (_, i) => {
    const hex = i.toString(16).padStart(12, '0');
    return {
      createdDate: new Date(STORED_DATE.getTime() + (count - i) * 1000),
      key: `inputs/t1/a1/u1/9ad3a0de-5555-4555-8555-${hex}.json`,
    };
  });
  const rows = [
    ...offloadedRows.map((r) => ({
      ...ROW_OWNER,
      createdDate: r.createdDate,
      teamNameSnapshot: 'T',
      exAppNameSnapshot: 'A',
      inputs: { __inputsRef: `s3://${INPUTS_BUCKET}/${r.key}` },
      outputs: null,
      status: 'success',
    })),
    {
      ...ROW_OWNER,
      createdDate: STORED_DATE,
      teamNameSnapshot: 'T',
      exAppNameSnapshot: 'A',
      inputs: { question: 'small inline inputs' },
      outputs: null,
      status: 'success',
    },
  ];
  const fake = {
    invokeExAppHistory: {
      async findMany(args: { take: number }) {
        return rows.slice(0, args.take);
      },
      async findUnique(args: { where: { teamId_exAppId_userId_createdDate: { createdDate: Date } } }) {
        const at = args.where.teamId_exAppId_userId_createdDate.createdDate.getTime();
        return rows.find((r) => r.createdDate.getTime() === at) ?? null;
      },
    },
  };
  return { prisma: fake as unknown as PrismaClient, offloadedRows };
}

test('listing a page of 100 offloaded inputs never reads the storage', async () => {
  const storage = makeFakeStorage();
  const { prisma, offloadedRows } = makeManyOffloadedRowsPrisma(100);
  for (const r of offloadedRows) {
    storage.seed(INPUTS_BUCKET, r.key, { question: `inputs of ${r.key}` });
  }
  const repo = new InvokeHistoryRepository(prisma, storage, INPUTS_BUCKET);

  const listed = await repo.listByScope(ROW_OWNER.teamId, ROW_OWNER.exAppId, ROW_OWNER.userId);

  assert.deepEqual(storage.gets, [], 'the list must not call getObject');
  assert.equal(listed.data.length, 100);
  assert.ok(listed.nextCursor, 'the inline row is on the next page');
  for (const row of listed.data) {
    assert.deepEqual(row.inputs, {});
    assert.equal(row.inputsOffloaded, true);
  }
});

/** updateMany の引数を記録し、決めた件数を返す最小 Prisma。 */
function makeUpdateManyPrisma(count: number) {
  const calls: { where: Record<string, unknown>; data: Record<string, unknown> }[] = [];
  const fake = {
    invokeExAppHistory: {
      async updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }) {
        calls.push(args);
        return { count };
      },
    },
  };
  return { calls, prisma: fake as unknown as PrismaClient };
}

const historyKey = { teamId: 't1', exAppId: 'a1', userId: 'u1', createdDate: new Date('2026-06-02T00:00:00.000Z') };

test('updateResult returns true when the history row was updated', async () => {
  const { calls, prisma } = makeUpdateManyPrisma(1);
  const repo = new InvokeHistoryRepository(prisma);

  assert.equal(await repo.updateResult(historyKey, 'success', 'ok'), true);
  assert.deepEqual(calls[0]?.where, historyKey);
  assert.deepEqual(calls[0]?.data, { status: 'success', outputs: 'ok' });
});

test('updateResult returns false instead of throwing when the history row is gone', async () => {
  const { prisma } = makeUpdateManyPrisma(0);
  const repo = new InvokeHistoryRepository(prisma);

  assert.equal(await repo.updateResult(historyKey, 'error', null), false);
});

test('failIfRunning only targets a running row and writes error', async () => {
  const { calls, prisma } = makeUpdateManyPrisma(0);
  const repo = new InvokeHistoryRepository(prisma);

  assert.equal(await repo.failIfRunning(historyKey, { error: { message: 'x' } }), false);
  assert.deepEqual(calls[0]?.where, { ...historyKey, status: 'running' });
  assert.deepEqual(calls[0]?.data, { status: 'error', outputs: { error: { message: 'x' } } });
});

test('inline inputs are listed as stored, without the offloaded mark', async () => {
  const storage = makeFakeStorage();
  const { prisma } = makeManyOffloadedRowsPrisma(1);
  const repo = new InvokeHistoryRepository(prisma, storage, INPUTS_BUCKET);

  const listed = await repo.listByScope(ROW_OWNER.teamId, ROW_OWNER.exAppId, ROW_OWNER.userId);

  assert.equal(listed.data.length, 2);
  assert.equal(listed.data[0]?.inputsOffloaded, true);
  assert.deepEqual(listed.data[1]?.inputs, { question: 'small inline inputs' });
  assert.equal(listed.data[1]?.inputsOffloaded, undefined);
  assert.deepEqual(storage.gets, []);
});

test('the single-row read still restores an offloaded inputs left out of the list', async () => {
  const storage = makeFakeStorage();
  const { prisma, offloadedRows } = makeManyOffloadedRowsPrisma(100);
  for (const r of offloadedRows) {
    storage.seed(INPUTS_BUCKET, r.key, { question: `inputs of ${r.key}` });
  }
  const repo = new InvokeHistoryRepository(prisma, storage, INPUTS_BUCKET);
  const target = offloadedRows[42];
  assert.ok(target);

  const single = await repo.findByKey(
    ROW_OWNER.teamId,
    ROW_OWNER.exAppId,
    ROW_OWNER.userId,
    String(target.createdDate.getTime()),
  );

  assert.deepEqual(single?.inputs, { question: `inputs of ${target.key}` });
  assert.equal(single?.inputsOffloaded, undefined);
  assert.deepEqual(storage.gets, [{ bucket: INPUTS_BUCKET, key: target.key, maxBytes: 50_331_648 }]);
});
