import type { RequestHandler } from 'express';
import { createApiHandler } from '../../lib/http/createApiHandler.js';
import { forbidden } from '../../lib/http/errors.js';
import { parseBody, requirePathParam } from '../../lib/http/validation.js';
import { toRecordedMessage } from '../../lib/serialize/chat.js';
import { type ChatsDeps, decodeCursor, encodeCursor } from './deps.js';
import { listMessagesQuerySchema } from './schemas.js';

/**
 * MIT 移植。本人の chat のメッセージ一覧。不在は 403（上流挙動）。
 * `take`（既定・最大は 1 チャットの上限件数）ごとに区切り、続きがあれば `lastEvaluatedKey` を返す。
 * 次のページは `exclusiveStartKey` にその値を渡して読む（GET /chats と同じ形）。
 */
export function createListMessagesHandler(deps: ChatsDeps): RequestHandler {
  return createApiHandler(async ({ req, auth }) => {
    const chatId = requirePathParam(req, 'chatId');
    const chat = await deps.chats.findById(auth.userId, chatId);
    if (!chat) {
      throw forbidden('Forbidden');
    }
    const { take, exclusiveStartKey } = parseBody(listMessagesQuerySchema, req.query);
    const { data, nextCursor } = await deps.messages.listByChat(chat.chatId, {
      take,
      after: decodeCursor(exclusiveStartKey),
    });
    return {
      status: 200,
      body: {
        messages: data.map(toRecordedMessage),
        lastEvaluatedKey: nextCursor ? encodeCursor(nextCursor) : undefined,
      },
    };
  });
}
