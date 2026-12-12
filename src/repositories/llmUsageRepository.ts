import type { PrismaClient } from '../generated/prisma/client.js';
import { getPrisma } from '../lib/db.js';
import { ttlExpireAt } from '../lib/ttl.js';

/** llm_usage の status。blocked＝予算・価格表で呼ばずに止めた。aborted＝利用者の切断で止まった。 */
export type LlmUsageStatus = 'succeeded' | 'failed' | 'blocked' | 'aborted';

/** 1 回の呼び出しの記録（本文は持たない）。 */
export interface LlmUsageRow {
  userId: string | null;
  useCase: string;
  backend: string;
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
  status: LlmUsageStatus;
  requestId: string | null;
}

/** 当日と当月の推計費用の合計（米ドル・全利用者）。 */
export interface CostTotals {
  dailyUsd: number;
  monthlyUsd: number;
}

/** 利用者別の集計の 1 行（日・モデル・use_case ごと）。 */
export interface LlmUsageAggregateRow {
  date: string;
  model: string;
  useCase: string;
  calls: number;
  failedCalls: number;
  blockedCalls: number;
  abortedCalls: number;
  promptTokens: number;
  completionTokens: number;
  avgLatencySec: number;
  estimatedCostUsd: number;
}

/** 使用量の記録と予算の判定が使う口（テストは fake を差し込む）。 */
export interface LlmUsageStore {
  insert(row: LlmUsageRow): Promise<void>;
  /** timeZone の暦で、当日と当月の estimated_cost_usd の合計。 */
  costTotals(timeZone: string): Promise<CostTotals>;
}

export interface LlmUsageQuery {
  /** 本人の行だけを集計する。 */
  aggregate(userId: string, from: string, to: string, timeZone: string): Promise<LlmUsageAggregateRow[]>;
}

interface RawAggregateRow {
  date: string;
  model: string;
  use_case: string;
  calls: number;
  failed_calls: number;
  blocked_calls: number;
  aborted_calls: number;
  prompt_tokens: bigint | number;
  completion_tokens: bigint | number;
  avg_latency_ms: number | null;
  estimated_cost_usd: number | null;
}

export class LlmUsageRepository implements LlmUsageStore, LlmUsageQuery {
  constructor(private readonly prisma: PrismaClient = getPrisma()) {}

  async insert(row: LlmUsageRow): Promise<void> {
    await this.prisma.llmUsage.create({ data: { ...row, expireAt: ttlExpireAt() } });
  }

  async costTotals(timeZone: string): Promise<CostTotals> {
    // 日と月の始まりを timeZone の暦で求め、UTC の時刻に戻して created_at の索引で引く。
    const rows = await this.prisma.$queryRaw<{ daily: number | null; monthly: number | null }[]>`
      SELECT
        COALESCE(SUM(estimated_cost_usd) FILTER (
          WHERE created_at >= (date_trunc('day', now() AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone})
        ), 0)::float8 AS daily,
        COALESCE(SUM(estimated_cost_usd), 0)::float8 AS monthly
      FROM llm_usage
      WHERE created_at >= (date_trunc('month', now() AT TIME ZONE ${timeZone}) AT TIME ZONE ${timeZone})`;
    const row = rows[0];
    return { dailyUsd: Number(row?.daily ?? 0), monthlyUsd: Number(row?.monthly ?? 0) };
  }

  async aggregate(userId: string, from: string, to: string, timeZone: string): Promise<LlmUsageAggregateRow[]> {
    // from・to は YYYY-MM-DD（ルートで検証済み）。timeZone の暦で [from 00:00, to の翌日 00:00) を引く。
    const rows = await this.prisma.$queryRaw<RawAggregateRow[]>`
      SELECT
        to_char(created_at AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS date,
        model,
        use_case,
        COUNT(*)::int AS calls,
        (COUNT(*) FILTER (WHERE status = 'failed'))::int AS failed_calls,
        (COUNT(*) FILTER (WHERE status = 'blocked'))::int AS blocked_calls,
        (COUNT(*) FILTER (WHERE status = 'aborted'))::int AS aborted_calls,
        COALESCE(SUM(prompt_tokens), 0)::bigint AS prompt_tokens,
        COALESCE(SUM(completion_tokens), 0)::bigint AS completion_tokens,
        AVG(latency_ms)::float8 AS avg_latency_ms,
        COALESCE(SUM(estimated_cost_usd), 0)::float8 AS estimated_cost_usd
      FROM llm_usage
      WHERE user_id = ${userId}
        AND created_at >= (${from}::date::timestamp AT TIME ZONE ${timeZone})
        AND created_at < ((${to}::date + 1)::timestamp AT TIME ZONE ${timeZone})
      GROUP BY 1, 2, 3
      ORDER BY 1, 2, 3`;
    return rows.map((r) => ({
      date: r.date,
      model: r.model,
      useCase: r.use_case,
      calls: Number(r.calls),
      failedCalls: Number(r.failed_calls),
      blockedCalls: Number(r.blocked_calls),
      abortedCalls: Number(r.aborted_calls),
      promptTokens: Number(r.prompt_tokens),
      completionTokens: Number(r.completion_tokens),
      avgLatencySec: Number(r.avg_latency_ms ?? 0) / 1000,
      estimatedCostUsd: Number(r.estimated_cost_usd ?? 0),
    }));
  }
}
