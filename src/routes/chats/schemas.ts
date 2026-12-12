import { z } from 'zod';
import { MESSAGES_PER_CHAT_MAX } from '../../repositories/messageRepository.js';

/**
 * chats の入力検証（上流 `schemas/` のアイデア領域 + 本リポ独自命名・エラー文字列）。
 * createMessages の body は上流 ToBeRecordedMessage 配列。content(JSON) 内包属性も検証する。
 */
export const updateChatTitleSchema = z.object({
  title: z.string({ error: 'タイトルの形式が不正です。' }).trim().min(1, 'タイトルは必須です。'),
});

/** 1 回の書き込みで受けるメッセージの件数の上限。web は普通 2〜3 件を送る（上流の一括書き込みも 25 件まで）。 */
export const MESSAGES_PER_REQUEST_MAX = 25;

/**
 * メッセージ 1 件の大きさの上限（JSON にしたときの UTF-8 のバイト数）。
 * 128k トークンの文脈を日本語で埋めても約 576KB なので、普通の会話の 1 件はこれに収まる。
 */
export const MESSAGE_MAX_BYTES = 1024 * 1024;

/** メッセージ 1 件に付ける添付（extraData）の件数の上限。web が 1 回に付けるのは最大 9 件。 */
export const EXTRA_DATA_PER_MESSAGE_MAX = 16;

/** createdDate の長さの上限。並び順と一覧の cursor に使う値で、web は "<ms>#0" の形を送る。 */
export const CREATED_DATE_MAX = 64;

const extraDataSchema = z.object({
  type: z.enum(['image', 'video', 'file', 'json']),
  name: z.string(),
  source: z.object({
    type: z.enum(['s3', 'base64', 'json']),
    mediaType: z.string(),
    data: z.string(),
  }),
});

const toBeRecordedMessageSchema = z
  .object({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string(),
    trace: z.string().optional(),
    extraData: z.array(extraDataSchema).max(EXTRA_DATA_PER_MESSAGE_MAX, 'too many extraData items').optional(),
    llmType: z.string().optional(),
    createdDate: z.string().max(CREATED_DATE_MAX, 'createdDate is too long').optional(),
    messageId: z.string(),
    usecase: z.string(),
  })
  .refine((m) => Buffer.byteLength(JSON.stringify(m), 'utf8') <= MESSAGE_MAX_BYTES, {
    message: 'message is too large',
  });

export const createMessagesSchema = z.object({
  messages: z.array(toBeRecordedMessageSchema).max(MESSAGES_PER_REQUEST_MAX, 'too many messages'),
});

/** メッセージ一覧の 1 ページの件数（take）。省略時は 1 チャットの上限件数で、上限内のチャットは全件を返す。 */
export const listMessagesQuerySchema = z.object({
  take: z.coerce
    .number({ error: 'take must be an integer' })
    .int('take must be an integer')
    .min(1, 'take must be at least 1')
    .max(MESSAGES_PER_CHAT_MAX, `take must be at most ${MESSAGES_PER_CHAT_MAX}`)
    .default(MESSAGES_PER_CHAT_MAX),
  exclusiveStartKey: z.string().optional(),
});
