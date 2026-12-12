-- チャットの期限を、そのチャットの発言の期限の最大まで上げる（下げない）。
-- 発言を保存するたびにチャットの expire_at を上げるようにしたので、それより前に保存した
-- チャットもそろえる。期限でチャットの行が消えると発言も連鎖で消えるため、作った時の期限の
-- ままだと最近の発言ごと消えてしまう。
-- 発言の無いチャットと、発言の期限がすべて NULL のチャットは変えない。

UPDATE "chats" AS c
SET "expire_at" = m."max_expire_at"
FROM (
    SELECT "chat_id", MAX("expire_at") AS "max_expire_at"
    FROM "messages"
    GROUP BY "chat_id"
) AS m
WHERE m."chat_id" = c."chat_id"
  AND m."max_expire_at" IS NOT NULL
  AND (c."expire_at" IS NULL OR c."expire_at" < m."max_expire_at");
