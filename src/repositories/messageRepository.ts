import { getPrisma } from '../lib/db.js';
import type { MessageRecord } from '../lib/serialize/chat.js';
import { ttlExpireAt } from '../lib/ttl.js';
import type { ToBeRecordedMessage } from '../types/genaiWeb.js';
import type { Prisma, PrismaClient } from '../generated/prisma/client.js';

/**
 * MIT 移植（上流 `repository/messageRepository.ts`、MIT）。
 * 専用カラム（chatId/createdDate/userId/role/feedback/llmType）以外の属性
 * （messageId/usecase/trace/extraData/content 本文）は content(JSON) に内包する
 * （Message.content「マルチパート対応 JSON」を活用、schema 変更不要）。
 * createdDate は上流の "<ms>#0" 形式を維持（schema は TEXT）。
 */
const messageSelect = {
  chatId: true,
  createdDate: true,
  userId: true,
  role: true,
  content: true,
  feedback: true,
  llmType: true,
} as const;

/**
 * 1 チャットに保存できるメッセージの件数の上限。保存は 364 日続くので、1 つのチャットに
 * 書き続けて共有の DB を埋められないようにする。1 往復は 2 件なので 500 往復ぶん。
 */
export const MESSAGES_PER_CHAT_MAX = 1000;

/** 書き込むとチャットの件数が上限を超えるとき。route 層が 400 に変える。 */
export class ChatMessageLimitError extends Error {
  constructor(readonly limit: number) {
    super(`a chat can hold at most ${limit} messages`);
    this.name = 'ChatMessageLimitError';
  }
}

/** メッセージ一覧の 1 ページと、続きがあるときの次の開始位置（最後の行の createdDate）。 */
export interface MessagePage {
  data: MessageRecord[];
  nextCursor?: string;
}

export class MessageRepository {
  constructor(private readonly prisma: PrismaClient = getPrisma()) {}

  /**
   * createdDate の昇順（上流 listMessages は ScanIndexForward 既定 = 昇順）で最大 take 件。
   * after を渡すと、その createdDate より後の行から返す（keyset。主キー (chatId, createdDate) の索引を使う）。
   */
  async listByChat(chatId: string, options: { take: number; after?: string }): Promise<MessagePage> {
    const { take, after } = options;
    const rows = await this.prisma.message.findMany({
      where: { chatId, ...(after !== undefined ? { createdDate: { gt: after } } : {}) },
      orderBy: { createdDate: 'asc' },
      take: take + 1,
      select: messageSelect,
    });
    const hasMore = rows.length > take;
    const data = hasMore ? rows.slice(0, take) : rows;
    const nextCursor = hasMore ? data[data.length - 1]?.createdDate : undefined;
    return { data, nextCursor };
  }

  /**
   * メッセージをまとめて保存する。保存後の件数が MESSAGES_PER_CHAT_MAX を超えるなら
   * 何も書かずに ChatMessageLimitError を投げる。同じチャットへの同時の書き込みで上限を
   * すり抜けないよう、チャットの行を FOR UPDATE で押さえてから数えて書く。
   * 書いた後、同じトランザクションでチャットの expire_at を今回の期限まで上げる（下げない）。
   * 期限でチャットの行が消えると発言も連鎖で消えるので、最後の発言から TTL の日数だけ残す。
   * 生の SQL で更新し、updated_date（@updatedAt）は動かさない。
   */
  async batchCreate(
    messages: ToBeRecordedMessage[],
    userId: string,
    chatId: string,
  ): Promise<MessageRecord[]> {
    const now = Date.now();
    const expireAt = ttlExpireAt();
    const rows = messages.map((m, i) => {
      // content(JSON) に可変属性を内包（undefined キーはスプレッドで除外）。
      const content = {
        content: m.content,
        messageId: m.messageId,
        usecase: m.usecase,
        ...(m.trace !== undefined ? { trace: m.trace } : {}),
        ...(m.extraData !== undefined ? { extraData: m.extraData } : {}),
      };
      return {
        chatId,
        createdDate: m.createdDate ?? `${now + i}#0`,
        userId,
        role: m.role,
        content: content as unknown as Prisma.InputJsonObject,
        feedback: 'none',
        llmType: m.llmType ?? '',
        expireAt,
      };
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM chats WHERE chat_id = ${chatId} FOR UPDATE`;
      const existing = await tx.message.count({ where: { chatId } });
      if (existing + rows.length > MESSAGES_PER_CHAT_MAX) {
        throw new ChatMessageLimitError(MESSAGES_PER_CHAT_MAX);
      }
      await tx.message.createMany({ data: rows });
      // GREATEST は NULL を無視するので、期限の無いチャットにも今回の期限が入る。
      // 期限は時差の印（Z）付きの文字列で渡す。Date をそのまま渡すと印の無い UTC の文字列になり、
      // 接続のタイムゾーンが UTC でない時にずれる。
      await tx.$executeRaw`UPDATE chats SET expire_at = GREATEST(expire_at, ${expireAt.toISOString()}::timestamptz) WHERE chat_id = ${chatId}`;
    });

    return rows.map((r) => ({
      chatId: r.chatId,
      createdDate: r.createdDate,
      userId: r.userId,
      role: r.role,
      content: r.content,
      feedback: r.feedback,
      llmType: r.llmType,
    }));
  }
}
