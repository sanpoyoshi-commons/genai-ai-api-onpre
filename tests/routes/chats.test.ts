import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { errorHandler } from '../../src/lib/http/createApiHandler.js';
import type { ChatRecord, MessageRecord } from '../../src/lib/serialize/chat.js';
import { requestContext } from '../../src/middleware/requestContext.js';
import { ChatMessageLimitError, MESSAGES_PER_CHAT_MAX } from '../../src/repositories/messageRepository.js';
import type { ChatsDeps } from '../../src/routes/chats/deps.js';
import { createChatsRouter } from '../../src/routes/chats/index.js';
import type { ToBeRecordedMessage } from '../../src/types/genaiWeb.js';

// ── ステートフル fake repository（DB 非依存・本人スコープを再現） ──
const chatStore = new Map<string, ChatRecord>();
const messageStore: MessageRecord[] = [];
let seq = 0;

const fakeChats = {
  async create(userId: string): Promise<ChatRecord> {
    const now = new Date();
    const rec: ChatRecord = { chatId: `c${++seq}`, userId, title: null, createdDate: now, updatedDate: now };
    chatStore.set(rec.chatId, rec);
    return rec;
  },
  async findById(userId: string, chatId: string): Promise<ChatRecord | null> {
    const rec = chatStore.get(chatId);
    return rec && rec.userId === userId ? rec : null;
  },
  async listByUser(userId: string): Promise<{ data: ChatRecord[]; nextCursor?: string }> {
    const data = [...chatStore.values()]
      .filter((c) => c.userId === userId)
      .sort((a, b) => b.createdDate.getTime() - a.createdDate.getTime());
    return { data, nextCursor: undefined };
  },
  async setTitle(chatId: string, title: string): Promise<ChatRecord> {
    const rec = chatStore.get(chatId);
    if (!rec) {
      throw new Error('not found');
    }
    rec.title = title;
    rec.updatedDate = new Date();
    return rec;
  },
  async delete(chatId: string): Promise<void> {
    chatStore.delete(chatId);
  },
};

const fakeMessages = {
  async listByChat(
    chatId: string,
    { take, after }: { take: number; after?: string },
  ): Promise<{ data: MessageRecord[]; nextCursor?: string }> {
    const rows = messageStore
      .filter((m) => m.chatId === chatId && (after === undefined || m.createdDate > after))
      .sort((a, b) => (a.createdDate < b.createdDate ? -1 : 1));
    const data = rows.slice(0, take);
    return { data, nextCursor: rows.length > take ? data[data.length - 1]?.createdDate : undefined };
  },
  async batchCreate(inputs: ToBeRecordedMessage[], userId: string, chatId: string): Promise<MessageRecord[]> {
    const existing = messageStore.filter((m) => m.chatId === chatId).length;
    if (existing + inputs.length > MESSAGES_PER_CHAT_MAX) {
      throw new ChatMessageLimitError(MESSAGES_PER_CHAT_MAX);
    }
    const now = Date.now();
    const rows = inputs.map((m, i) => ({
      chatId,
      createdDate: m.createdDate ?? `${now + i}#0`,
      userId,
      role: m.role,
      content: { content: m.content, messageId: m.messageId, usecase: m.usecase, trace: m.trace, extraData: m.extraData },
      feedback: 'none',
      llmType: m.llmType ?? '',
    }));
    messageStore.push(...rows);
    return rows;
  },
};

const deps = { chats: fakeChats, messages: fakeMessages } as unknown as ChatsDeps;

let server: Server;
let baseUrl: string;

before(async () => {
  const app = express();
  app.use(requestContext);
  app.use(express.json({ limit: '48mb' })); // 本番の既定と同じ。上限の検証は zod に任せる。
  app.use((req, _res, next) => {
    req.auth = { userId: 'user-1', groups: [], claims: {} };
    next();
  });
  app.use('/api', createChatsRouter(deps));
  app.use(errorHandler);

  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      baseUrl = `http://127.0.0.1:${port}`;
      resolve();
    });
  });
});

after(() => {
  server?.close();
});

beforeEach(() => {
  chatStore.clear();
  messageStore.length = 0;
  seq = 0;
});

function api(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${baseUrl}/api${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
  });
}

test('POST /chats は源内 Chat 型（user#/chat# プレフィックス）で 200 を返す', async () => {
  const res = await api('/chats', { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  const { chat } = (await res.json()) as { chat: Record<string, string> };
  assert.equal(chat.id, 'user#user-1');
  assert.match(chat.chatId, /^chat#/);
  assert.equal(chat.usecase, '');
  assert.equal(chat.title, '');
  assert.match(chat.createdDate, /^\d+$/); // ms 文字列
});

test('GET /chats は本人のチャットのみ（新しい順）を data で返す', async () => {
  await fakeChats.create('user-1');
  await fakeChats.create('user-2'); // 他人
  const res = await api('/chats');
  assert.equal(res.status, 200);
  const { data } = (await res.json()) as { data: { id: string }[] };
  assert.equal(data.length, 1);
  assert.equal(data[0]?.id, 'user#user-1');
});

test('GET /chats/:chatId は本人の chat を返す', async () => {
  const c = await fakeChats.create('user-1');
  const res = await api(`/chats/${c.chatId}`);
  assert.equal(res.status, 200);
  const { chat } = (await res.json()) as { chat: { chatId: string } | null };
  assert.equal(chat?.chatId, `chat#${c.chatId}`);
});

test('GET /chats/:chatId は他人の chat には { chat: null }', async () => {
  const c = await fakeChats.create('user-2');
  const res = await api(`/chats/${c.chatId}`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { chat: null });
});

test('PUT /chats/:chatId/title は本人の chat のタイトルを更新', async () => {
  const c = await fakeChats.create('user-1');
  const res = await api(`/chats/${c.chatId}/title`, { method: 'PUT', body: JSON.stringify({ title: '新題' }) });
  assert.equal(res.status, 200);
  const { chat } = (await res.json()) as { chat: { title: string } };
  assert.equal(chat.title, '新題');
});

test('PUT /chats/:chatId/title は不在で 404', async () => {
  const res = await api('/chats/missing/title', { method: 'PUT', body: JSON.stringify({ title: 'x' }) });
  assert.equal(res.status, 404);
});

test('PUT /chats/:chatId/title は空タイトルで 400（zod）', async () => {
  const c = await fakeChats.create('user-1');
  const res = await api(`/chats/${c.chatId}/title`, { method: 'PUT', body: JSON.stringify({ title: '  ' }) });
  assert.equal(res.status, 400);
});

test('DELETE /chats/:chatId は 204（冪等）', async () => {
  const c = await fakeChats.create('user-1');
  const res = await api(`/chats/${c.chatId}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.equal(chatStore.has(c.chatId), false);

  const again = await api(`/chats/${c.chatId}`, { method: 'DELETE' });
  assert.equal(again.status, 204);
});

test('GET /chats/:chatId/messages は他人の chat で 403', async () => {
  const c = await fakeChats.create('user-2');
  const res = await api(`/chats/${c.chatId}/messages`);
  assert.equal(res.status, 403);
});

test('POST /chats/:chatId/messages は本人 chat へ作成し RecordedMessage を返す', async () => {
  const c = await fakeChats.create('user-1');
  const body = JSON.stringify({
    messages: [{ role: 'user', content: 'こんにちは', messageId: 'm1', usecase: 'chat' }],
  });
  const res = await api(`/chats/${c.chatId}/messages`, { method: 'POST', body });
  assert.equal(res.status, 200);
  const { messages } = (await res.json()) as { messages: Record<string, unknown>[] };
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.id, `chat#${c.chatId}`);
  assert.equal(messages[0]?.content, 'こんにちは');
  assert.equal(messages[0]?.messageId, 'm1');
  assert.equal(messages[0]?.feedback, 'none');
});

test('POST /chats/:chatId/messages は他人 chat で 403', async () => {
  const c = await fakeChats.create('user-2');
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'x', messageId: 'm1', usecase: 'chat' }] });
  const res = await api(`/chats/${c.chatId}/messages`, { method: 'POST', body });
  assert.equal(res.status, 403);
});

test('POST /chats/:chatId/messages は s3 extraData をストレージ未配線時に 400', async () => {
  const c = await fakeChats.create('user-1');
  const body = JSON.stringify({
    messages: [
      {
        role: 'user',
        content: 'x',
        messageId: 'm1',
        usecase: 'chat',
        extraData: [{ type: 'file', name: 'a.pdf', source: { type: 's3', mediaType: 'application/pdf', data: 'https://x/a' } }],
      },
    ],
  });
  const res = await api(`/chats/${c.chatId}/messages`, { method: 'POST', body });
  assert.equal(res.status, 400);
});

function msg(i: number, extra: Partial<ToBeRecordedMessage> = {}): ToBeRecordedMessage {
  return { role: 'user', content: `m${i}`, messageId: `id${i}`, usecase: 'chat', ...extra };
}

function postMessages(chatId: string, messages: unknown[]): Promise<Response> {
  return api(`/chats/${chatId}/messages`, { method: 'POST', body: JSON.stringify({ messages }) });
}

test('POST /chats/:chatId/messages は 1 回 25 件までを受け、26 件で 400', async () => {
  const c = await fakeChats.create('user-1');
  const ok = await postMessages(c.chatId, Array.from({ length: 25 }, (_, i) => msg(i)));
  assert.equal(ok.status, 200);

  const ng = await postMessages(c.chatId, Array.from({ length: 26 }, (_, i) => msg(i)));
  assert.equal(ng.status, 400);
  assert.match(((await ng.json()) as { error?: string }).error ?? '', /too many messages/);
});

test('POST /chats/:chatId/messages は 1 件が 1MiB を超えると 400（content・trace の合計）', async () => {
  const c = await fakeChats.create('user-1');
  // 日本語 1 字は UTF-8 で 3 バイト。content 30 万字（約 900KB）は通る。
  const ok = await postMessages(c.chatId, [msg(0, { content: 'あ'.repeat(300_000) })]);
  assert.equal(ok.status, 200);

  // content と trace を合わせて 1MiB を超えると断る。
  const ng = await postMessages(c.chatId, [msg(1, { content: 'あ'.repeat(300_000), trace: 'x'.repeat(200_000) })]);
  assert.equal(ng.status, 400);
  assert.match(((await ng.json()) as { error?: string }).error ?? '', /message is too large/);
  assert.equal(messageStore.length, 1);
});

test('POST /chats/:chatId/messages は extraData が 17 件以上で 400', async () => {
  const c = await fakeChats.create('user-1');
  const item = { type: 'json', name: 'a', source: { type: 'json', mediaType: 'application/json', data: '{}' } };
  const ng = await postMessages(c.chatId, [msg(0, { extraData: Array(17).fill(item) })]);
  assert.equal(ng.status, 400);
  assert.match(((await ng.json()) as { error?: string }).error ?? '', /too many extraData items/);
});

test('POST /chats/:chatId/messages は長すぎる createdDate を 400', async () => {
  const c = await fakeChats.create('user-1');
  const ng = await postMessages(c.chatId, [msg(0, { createdDate: '1'.repeat(65) })]);
  assert.equal(ng.status, 400);
});

test('POST /chats/:chatId/messages はチャットの件数が上限を超える書き込みを 400 にし、何も保存しない', async () => {
  const c = await fakeChats.create('user-1');
  for (let i = 0; i < MESSAGES_PER_CHAT_MAX; i++) {
    messageStore.push({
      chatId: c.chatId,
      createdDate: `${1_700_000_000_000 + i}#0`,
      userId: 'user-1',
      role: 'user',
      content: { content: `m${i}` },
      feedback: 'none',
      llmType: '',
    });
  }
  const ng = await postMessages(c.chatId, [msg(0)]);
  assert.equal(ng.status, 400);
  assert.match(((await ng.json()) as { error?: string }).error ?? '', /too many messages in the chat/);
  assert.equal(messageStore.length, MESSAGES_PER_CHAT_MAX);
});

test('GET /chats/:chatId/messages は take で区切り、lastEvaluatedKey で続きを読める', async () => {
  const c = await fakeChats.create('user-1');
  const created = await postMessages(
    c.chatId,
    Array.from({ length: 5 }, (_, i) => msg(i, { createdDate: `${1_700_000_000_000 + i}#0` })),
  );
  assert.equal(created.status, 200);

  const first = await api(`/chats/${c.chatId}/messages?take=2`);
  assert.equal(first.status, 200);
  const page1 = (await first.json()) as { messages: { content: string }[]; lastEvaluatedKey?: string };
  assert.deepEqual(
    page1.messages.map((m) => m.content),
    ['m0', 'm1'],
  );
  assert.ok(page1.lastEvaluatedKey);

  const second = await api(
    `/chats/${c.chatId}/messages?take=2&exclusiveStartKey=${encodeURIComponent(page1.lastEvaluatedKey ?? '')}`,
  );
  const page2 = (await second.json()) as { messages: { content: string }[]; lastEvaluatedKey?: string };
  assert.deepEqual(
    page2.messages.map((m) => m.content),
    ['m2', 'm3'],
  );

  const third = await api(
    `/chats/${c.chatId}/messages?take=2&exclusiveStartKey=${encodeURIComponent(page2.lastEvaluatedKey ?? '')}`,
  );
  const page3 = (await third.json()) as { messages: { content: string }[]; lastEvaluatedKey?: string };
  assert.deepEqual(
    page3.messages.map((m) => m.content),
    ['m4'],
  );
  assert.equal(page3.lastEvaluatedKey, undefined);
});

test('GET /chats/:chatId/messages は take を省くと上限件数まで全件を返す（lastEvaluatedKey なし）', async () => {
  const c = await fakeChats.create('user-1');
  await postMessages(
    c.chatId,
    Array.from({ length: 3 }, (_, i) => msg(i, { createdDate: `${1_700_000_000_000 + i}#0` })),
  );
  const res = await api(`/chats/${c.chatId}/messages`);
  const body = (await res.json()) as { messages: unknown[]; lastEvaluatedKey?: string };
  assert.equal(body.messages.length, 3);
  assert.equal(body.lastEvaluatedKey, undefined);
});

test('GET /chats/:chatId/messages は範囲外・整数でない take を 400', async () => {
  const c = await fakeChats.create('user-1');
  for (const take of ['0', String(MESSAGES_PER_CHAT_MAX + 1), '1.5', 'abc']) {
    const res = await api(`/chats/${c.chatId}/messages?take=${take}`);
    assert.equal(res.status, 400, `take=${take}`);
  }
});
