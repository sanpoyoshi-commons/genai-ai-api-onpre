/**
 * TTL 期限の算出（上流 `repository/client.ts` の TTL_DAYS=364 既定に対応）。
 *
 * 上流は epoch 秒で expire_at を持つが、本リポは TIMESTAMPTZ（Date）で保持する（schema.prisma）。
 * 本関数は期限の値を作るだけで、行を消さない。期限を過ぎた行は、デプロイ層の PostgreSQL に
 * 入れる pg_cron のジョブが消す（genai-deploy-onpre）。api の側では消さない。
 *
 * - 期限で消すのは chats と llm_usage。messages は chats の行が消える時に連鎖（ON DELETE CASCADE）で消える。
 * - messages は自分の expire_at では消さない。値は埋め続ける。チャットの expire_at は、発言を保存する
 *   たびに発言の期限まで上がる（messageRepository の batchCreate）ので、最後の発言から TTL_DAYS 日残る。
 * - system_contexts は期限で消さない。値は埋め続ける。
 * - pg_cron のジョブが入っていない環境では、期限を過ぎても行は残る。
 */
const TTL_DAYS = Number(process.env.TTL_DAYS ?? '364');

export function ttlExpireAt(now: Date = new Date()): Date {
  return new Date(now.getTime() + TTL_DAYS * 24 * 60 * 60 * 1000);
}
