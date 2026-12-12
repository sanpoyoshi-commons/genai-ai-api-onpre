import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import {
  ChatMessageLimitError,
  MESSAGES_PER_CHAT_MAX,
  MessageRepository,
} from '../../src/repositories/messageRepository.js';
import type { ToBeRecordedMessage } from '../../src/types/genaiWeb.js';

interface Row {
  chatId: string;
  createdDate: string;
  expireAt?: Date;
}

/** findMany・count・createMany・$transaction・$queryRaw・$executeRaw だけを持つ、メモリ上の最小 Prisma。 */
function makeFakePrisma(rows: Row[]) {
  const calls = {
    locks: [] as string[],
    findMany: [] as unknown[],
    updates: [] as { sql: string; values: unknown[] }[],
  };
  const message = {
    async findMany(args: { where: { chatId: string; createdDate?: { gt: string } }; take: number }) {
      calls.findMany.push(args);
      const gt = args.where.createdDate?.gt;
      return rows
        .filter((r) => r.chatId === args.where.chatId && (gt === undefined || r.createdDate > gt))
        .sort((a, b) => (a.createdDate < b.createdDate ? -1 : 1))
        .slice(0, args.take);
    },
    async count(args: { where: { chatId: string } }) {
      return rows.filter((r) => r.chatId === args.where.chatId).length;
    },
    async createMany(args: { data: Row[] }) {
      rows.push(...args.data);
      return { count: args.data.length };
    },
  };
  const tx = {
    message,
    async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      calls.locks.push(`${strings.join('?')}|${values.join(',')}`);
      return [];
    },
    async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
      calls.updates.push({ sql: strings.join('?'), values });
      return 1;
    },
  };
  const prisma = {
    message,
    async $transaction<T>(fn: (t: typeof tx) => Promise<T>): Promise<T> {
      // 本物と同じく、fn が投げたら書いた行を戻す。
      const before = rows.length;
      try {
        return await fn(tx);
      } catch (err) {
        rows.length = before;
        throw err;
      }
    },
  };
  return { prisma: prisma as unknown as PrismaClient, calls };
}

function seed(chatId: string, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ chatId, createdDate: `${1_700_000_000_000 + i}#0` }));
}

const msg = (i: number): ToBeRecordedMessage => ({ role: 'user', content: `m${i}`, messageId: `id${i}`, usecase: 'chat' });

test('batchCreate はチャットの行を FOR UPDATE で押さえてから書く', async () => {
  const { prisma, calls } = makeFakePrisma([]);
  const repo = new MessageRepository(prisma);
  await repo.batchCreate([msg(0), msg(1)], 'u1', 'c1');
  assert.equal(calls.locks.length, 1);
  assert.match(calls.locks[0] ?? '', /SELECT 1 FROM chats WHERE chat_id = \? FOR UPDATE\|c1/);
});

test('batchCreate は上限ちょうどまで書け、超える書き込みは ChatMessageLimitError で 1 件も書かない', async () => {
  const rows = seed('c1', MESSAGES_PER_CHAT_MAX - 2);
  const { prisma } = makeFakePrisma(rows);
  const repo = new MessageRepository(prisma);

  await repo.batchCreate([msg(0), msg(1)], 'u1', 'c1');
  assert.equal(rows.length, MESSAGES_PER_CHAT_MAX);

  await assert.rejects(repo.batchCreate([msg(2)], 'u1', 'c1'), ChatMessageLimitError);
  assert.equal(rows.length, MESSAGES_PER_CHAT_MAX);
});

test('batchCreate はチャットの expire_at を、書いた発言と同じ期限まで GREATEST で上げる', async () => {
  const rows: Row[] = [];
  const { prisma, calls } = makeFakePrisma(rows);
  const repo = new MessageRepository(prisma);
  await repo.batchCreate([msg(0), msg(1)], 'u1', 'c1');

  assert.equal(calls.updates.length, 1);
  const update = calls.updates[0];
  assert.match(
    update?.sql ?? '',
    /UPDATE chats SET expire_at = GREATEST\(expire_at, \?::timestamptz\) WHERE chat_id = \?/,
  );
  const [expireAt, chatId] = update?.values ?? [];
  assert.equal(chatId, 'c1');
  // 時差の印（Z）付きの ISO 8601 で、発言に入れた期限と同じ時刻。
  assert.equal(typeof expireAt, 'string');
  assert.match(expireAt as string, /Z$/);
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.expireAt?.toISOString(), expireAt);
  }
});

test('batchCreate は上限を超えて書かない時、チャットの expire_at も上げない', async () => {
  const { prisma, calls } = makeFakePrisma(seed('c1', MESSAGES_PER_CHAT_MAX));
  const repo = new MessageRepository(prisma);
  await assert.rejects(repo.batchCreate([msg(0)], 'u1', 'c1'), ChatMessageLimitError);
  assert.equal(calls.updates.length, 0);
});

test('batchCreate の上限はチャットごとに数える', async () => {
  const rows = seed('full', MESSAGES_PER_CHAT_MAX);
  const { prisma } = makeFakePrisma(rows);
  const repo = new MessageRepository(prisma);
  await repo.batchCreate([msg(0)], 'u1', 'other');
  assert.equal(rows.filter((r) => r.chatId === 'other').length, 1);
});

test('listByChat は take 件で区切り、nextCursor の後ろから続きを返す', async () => {
  const { prisma, calls } = makeFakePrisma(seed('c1', 5));
  const repo = new MessageRepository(prisma);

  const p1 = await repo.listByChat('c1', { take: 2 });
  assert.deepEqual(
    p1.data.map((r) => r.createdDate),
    ['1700000000000#0', '1700000000001#0'],
  );
  assert.equal(p1.nextCursor, '1700000000001#0');
  // 続きの有無を知るため、1 件多く読む。
  assert.equal((calls.findMany[0] as { take: number }).take, 3);

  const p2 = await repo.listByChat('c1', { take: 2, after: p1.nextCursor });
  assert.deepEqual(
    p2.data.map((r) => r.createdDate),
    ['1700000000002#0', '1700000000003#0'],
  );

  const p3 = await repo.listByChat('c1', { take: 2, after: p2.nextCursor });
  assert.deepEqual(
    p3.data.map((r) => r.createdDate),
    ['1700000000004#0'],
  );
  assert.equal(p3.nextCursor, undefined);
});
