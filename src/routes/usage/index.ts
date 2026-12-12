import { type RequestHandler, Router } from 'express';
import { z } from 'zod';
import { createApiHandler } from '../../lib/http/createApiHandler.js';
import { badRequest } from '../../lib/http/errors.js';
import { parseBody } from '../../lib/http/validation.js';
import type { LlmUsageAggregateRow, LlmUsageQuery } from '../../repositories/llmUsageRepository.js';

/** 1 回で引ける期間の上限（日数・from と to を含む）。 */
export const USAGE_MAX_RANGE_DAYS = 92;

export interface UsageDeps {
  usage: LlmUsageQuery;
  /** 日の区切りに使う時間帯（LLM_BUDGET_TZ）。 */
  timeZone: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** YYYY-MM-DD が暦にある日か（2026-02-30 のような値を弾く）。 */
function isCalendarDate(value: string): boolean {
  if (!DATE_RE.test(value)) {
    return false;
  }
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

const usageQuerySchema = z.object({
  from: z.string().refine(isCalendarDate, 'from は YYYY-MM-DD で指定してください。'),
  to: z.string().refine(isCalendarDate, 'to は YYYY-MM-DD で指定してください。'),
});

function daysInclusive(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.round(ms / 86_400_000) + 1;
}

type Totals = Omit<LlmUsageAggregateRow, 'date' | 'model' | 'useCase' | 'avgLatencySec'> & { avgLatencySec: number };

function sumRows(rows: LlmUsageAggregateRow[]): Totals {
  const totals: Totals = {
    calls: 0,
    failedCalls: 0,
    blockedCalls: 0,
    abortedCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    avgLatencySec: 0,
    estimatedCostUsd: 0,
  };
  let latencySum = 0;
  for (const r of rows) {
    totals.calls += r.calls;
    totals.failedCalls += r.failedCalls;
    totals.blockedCalls += r.blockedCalls;
    totals.abortedCalls += r.abortedCalls;
    totals.promptTokens += r.promptTokens;
    totals.completionTokens += r.completionTokens;
    totals.estimatedCostUsd += r.estimatedCostUsd;
    latencySum += r.avgLatencySec * r.calls;
  }
  totals.avgLatencySec = totals.calls > 0 ? latencySum / totals.calls : 0;
  return totals;
}

/**
 * GET /usage?from=YYYY-MM-DD&to=YYYY-MM-DD：本人の LLM の使用量を、日別・モデル別・use_case 別に返す。
 * 日付は timeZone の暦で切る。期間は from と to を含めて 92 日まで（超えたら 400）。他人の行は返さない。
 */
export function createGetUsageHandler(deps: UsageDeps): RequestHandler {
  return createApiHandler(async ({ req, auth }) => {
    const { from, to } = parseBody(usageQuerySchema, req.query);
    if (from > to) {
      throw badRequest('from は to より前の日付にしてください。');
    }
    if (daysInclusive(from, to) > USAGE_MAX_RANGE_DAYS) {
      throw badRequest(`期間は ${USAGE_MAX_RANGE_DAYS} 日以内で指定してください。`);
    }
    const rows = await deps.usage.aggregate(auth.userId, from, to, deps.timeZone);
    return {
      status: 200,
      body: { from, to, timeZone: deps.timeZone, rows, totals: sumRows(rows) },
    };
  });
}

export function createUsageRouter(deps: UsageDeps): Router {
  const router = Router();
  router.get('/usage', createGetUsageHandler(deps));
  return router;
}
