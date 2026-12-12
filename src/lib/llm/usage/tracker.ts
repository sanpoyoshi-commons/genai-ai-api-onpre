import type { Logger } from 'pino';
import { currentUserId, getRequestLogger } from '../../../middleware/requestContext.js';
import type { LlmUsageStatus, LlmUsageStore } from '../../../repositories/llmUsageRepository.js';
import { ApiError } from '../../http/errors.js';
import { estimateCostUsd, isCloudBackend, type LlmUsageConfig } from './config.js';

/** LLM を呼ぶ経路の名前（llm_usage.use_case）。 */
export type LlmUseCase =
  | 'predict'
  | 'predict_stream'
  | 'predict_title'
  | 'rag'
  | 'law_rag'
  | 'code_interpreter'
  | 'judge';

/** 予算の予告（75% 以上で付ける）。ratio は 1 を超えてよい。 */
export interface BudgetWarning {
  scope: 'daily' | 'monthly';
  ratio: number;
}

/** 応答に添える 1 回分の使用量（ストリームの最後の行の usage）。 */
export interface LlmUsageReport {
  model: string;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
  estimatedCostUsd: number;
  budgetWarning?: BudgetWarning;
}

export type LlmUsageBlockCode = 'LLM_BUDGET_EXCEEDED' | 'LLM_PRICING_MISSING';

export const BUDGET_WARNING_RATIO = 0.75;

/** cloud の経路を呼ばずに止めた（予算超え＝429、価格表に無いモデル＝503）。 */
export class LlmUsageBlockedError extends ApiError {
  readonly code: LlmUsageBlockCode;

  constructor(code: LlmUsageBlockCode, model: string) {
    super(
      code === 'LLM_BUDGET_EXCEEDED' ? 429 : 503,
      code === 'LLM_BUDGET_EXCEEDED'
        ? 'cloud の LLM の利用額が上限に達したため、呼び出しを止めました。上限は管理者が LLM_BUDGET_USD_DAILY・LLM_BUDGET_USD_MONTHLY で設定しています。'
        : `モデル ${model} の価格が価格表にないため、cloud の LLM を呼び出せません。管理者が LLM_PRICING_JSON にこのモデルを足してください。`,
    );
    this.name = 'LlmUsageBlockedError';
    this.code = code;
  }
}

export function isLlmUsageBlockedError(err: unknown): err is LlmUsageBlockedError {
  return err instanceof LlmUsageBlockedError;
}

export interface CallIdentity {
  backend: string;
  model: string;
  useCase: LlmUseCase;
  requestId?: string;
}

export interface CallOutcome extends CallIdentity {
  status: Exclude<LlmUsageStatus, 'blocked'>;
  promptTokens: number;
  completionTokens: number;
  latencyMs: number;
}

/**
 * 使用量の記録と cloud の予算上限。呼び出しの前に beforeCall、後に afterCall を呼ぶ。
 * 記録の失敗で応答は止めない（llm_usage_write_failed をログに出すだけ）。プロンプトと出力の本文は受け取らない。
 */
export class LlmUsageTracker {
  constructor(
    private readonly store: LlmUsageStore,
    private readonly config: LlmUsageConfig,
  ) {}

  private hasBudget(): boolean {
    return this.config.budgetDailyUsd !== undefined || this.config.budgetMonthlyUsd !== undefined;
  }

  /** cloud の経路なら価格表と予算を確かめ、止める時は blocked の行を書いて LlmUsageBlockedError を投げる。 */
  async beforeCall(call: CallIdentity): Promise<void> {
    if (!isCloudBackend(call.backend)) {
      return;
    }
    if (!this.config.pricing.has(call.model)) {
      await this.block(call, 'LLM_PRICING_MISSING');
    }
    if (!this.hasBudget()) {
      return;
    }
    const totals = await this.store.costTotals(this.config.timeZone);
    const { budgetDailyUsd, budgetMonthlyUsd } = this.config;
    if (
      (budgetDailyUsd !== undefined && totals.dailyUsd >= budgetDailyUsd) ||
      (budgetMonthlyUsd !== undefined && totals.monthlyUsd >= budgetMonthlyUsd)
    ) {
      await this.block(call, 'LLM_BUDGET_EXCEEDED');
    }
  }

  private async block(call: CallIdentity, code: LlmUsageBlockCode): Promise<never> {
    const log = getRequestLogger();
    log.warn(
      { event: 'llm_call_blocked', reason_code: code, backend: call.backend, model: call.model, use_case: call.useCase },
      'llm call blocked before reaching the backend',
    );
    await this.write(log, {
      ...call,
      status: 'blocked',
      promptTokens: 0,
      completionTokens: 0,
      latencyMs: 0,
      estimatedCostUsd: 0,
    });
    throw new LlmUsageBlockedError(code, call.model);
  }

  /** 1 行を書き、応答に添える使用量を返す（予算の予告は cloud で予算がある時だけ）。 */
  async afterCall(outcome: CallOutcome): Promise<LlmUsageReport> {
    const log = getRequestLogger();
    const cloud = isCloudBackend(outcome.backend);
    const price = cloud ? this.config.pricing.get(outcome.model) : undefined;
    const estimatedCostUsd = price ? estimateCostUsd(price, outcome.promptTokens, outcome.completionTokens) : 0;
    await this.write(log, { ...outcome, estimatedCostUsd });

    const report: LlmUsageReport = {
      model: outcome.model,
      promptTokens: outcome.promptTokens,
      completionTokens: outcome.completionTokens,
      latencyMs: outcome.latencyMs,
      estimatedCostUsd,
    };
    if (cloud && this.hasBudget()) {
      const warning = await this.budgetWarning(log);
      if (warning) {
        report.budgetWarning = warning;
      }
    }
    return report;
  }

  private async budgetWarning(log: Logger): Promise<BudgetWarning | undefined> {
    let totals: { dailyUsd: number; monthlyUsd: number };
    try {
      totals = await this.store.costTotals(this.config.timeZone);
    } catch (err) {
      log.warn(
        { event: 'llm_budget_read_failed', error: { message: err instanceof Error ? err.message : String(err) } },
        'could not read llm budget totals',
      );
      return undefined;
    }
    const candidates: BudgetWarning[] = [];
    if (this.config.budgetDailyUsd !== undefined) {
      candidates.push({ scope: 'daily', ratio: totals.dailyUsd / this.config.budgetDailyUsd });
    }
    if (this.config.budgetMonthlyUsd !== undefined) {
      candidates.push({ scope: 'monthly', ratio: totals.monthlyUsd / this.config.budgetMonthlyUsd });
    }
    const top = candidates.sort((a, b) => b.ratio - a.ratio)[0];
    return top && top.ratio >= BUDGET_WARNING_RATIO ? top : undefined;
  }

  private async write(
    log: Logger,
    row: CallIdentity & {
      status: LlmUsageStatus;
      promptTokens: number;
      completionTokens: number;
      latencyMs: number;
      estimatedCostUsd: number;
    },
  ): Promise<void> {
    try {
      await this.store.insert({
        userId: currentUserId() ?? null,
        useCase: row.useCase,
        backend: row.backend,
        model: row.model,
        promptTokens: row.promptTokens,
        completionTokens: row.completionTokens,
        latencyMs: row.latencyMs,
        estimatedCostUsd: row.estimatedCostUsd,
        status: row.status,
        requestId: row.requestId ?? null,
      });
    } catch (err) {
      log.error(
        {
          event: 'llm_usage_write_failed',
          use_case: row.useCase,
          status: row.status,
          error: { message: err instanceof Error ? err.message : String(err) },
        },
        'could not record llm usage',
      );
    }
  }
}
