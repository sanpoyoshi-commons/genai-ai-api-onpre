import { createHash } from 'node:crypto';
import type { HistoryKey } from '../../repositories/invokeHistoryRepository.js';

/** ExApp への初回 POST に付けるヘッダの名前。 */
export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

/**
 * ジョブの履歴キーから、ExApp への初回 POST に付ける Idempotency-Key の値を作る。
 *
 * worker は応答を待ちきれなかったジョブを再配信し、同じ入力で POST し直す。ExApp 側がその送り直しを
 * 同じ要求として扱えるよう、再配信でも変わらない値を送る。
 *
 * 値は `sha256(JSON.stringify([teamId, exAppId, userId, createdDate.toISOString()]))` の hex（64 文字）。
 * - 配列の JSON にするのは、区切り文字を含む値でも連結が曖昧にならないようにするため。
 * - createdDate は ISO 8601（UTC・ミリ秒付き）の文字列に固定する。
 * - ハッシュにするのは、userId を ExApp へそのまま渡さないため。
 *
 * createdDate が不正な日付のときは RangeError を投げる（toISOString の挙動）。
 */
export function buildIdempotencyKey(key: HistoryKey): string {
  const material = JSON.stringify([key.teamId, key.exAppId, key.userId, key.createdDate.toISOString()]);
  return createHash('sha256').update(material, 'utf8').digest('hex');
}
