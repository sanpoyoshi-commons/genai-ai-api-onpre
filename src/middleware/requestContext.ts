import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { logger } from '../lib/logger.js';

/**
 * リクエスト相関コンテキスト。
 * 入口で request_id を採番（X-Request-ID 尊重、無ければ UUID v4）し、AsyncLocalStorage に
 * child logger とともに保存する。以降のコードは getRequestLogger() で request_id 付きロガーを
 * call site の引き回しなしに取得できる（自動伝播）。
 */
interface RequestStore {
  requestId: string;
  log: Logger;
  /** 認証を通った利用者（requireAuth が入れる）。使用量の記録などに使う。 */
  userId?: string;
}

const storage = new AsyncLocalStorage<RequestStore>();
const REQUEST_ID_HEADER = 'x-request-id';

export const requestContext: RequestHandler = (req, res, next) => {
  const raw = req.headers[REQUEST_ID_HEADER];
  const incoming = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  const requestId = incoming && incoming.length > 0 ? incoming : randomUUID();
  res.setHeader('X-Request-ID', requestId);
  const log = logger.child({ request_id: requestId });
  storage.run({ requestId, log }, () => {
    next();
  });
};

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function getRequestLogger(): Logger {
  return storage.getStore()?.log ?? logger;
}

/** 認証を通った利用者を、この要求の文脈に記録する（requireAuth から呼ぶ）。 */
export function setRequestUserId(userId: string): void {
  const store = storage.getStore();
  if (store) {
    store.userId = userId;
  }
}

export function currentUserId(): string | undefined {
  return storage.getStore()?.userId;
}

/** 要求の文脈の中で fn を走らせる（テストや、要求の外で同じ文脈を作りたい時に使う）。 */
export function runWithRequestContext<T>(context: { requestId: string; log?: Logger; userId?: string }, fn: () => T): T {
  return storage.run({ requestId: context.requestId, log: context.log ?? logger, userId: context.userId }, fn);
}
