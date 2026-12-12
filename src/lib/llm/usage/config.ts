/**
 * LLM の使用量の記録と cloud の予算上限の設定（env 由来）。api の起動時に読み、読めない値は起動時に例外にする
 * （黙って上限なしや価格 0 に倒さない）。
 *
 * - LLM_PRICING_JSON：cloud のモデルの価格表。`{"<model>": {"inputUsdPerMTok": 0.4, "outputUsdPerMTok": 1.6}}`
 *   （100 万トークンあたりの米ドル）。未設定は空。価格表に無い cloud のモデルは呼ばずに止める。
 * - LLM_BUDGET_USD_DAILY ／ LLM_BUDGET_USD_MONTHLY：cloud の経路の 1 日 ／ 1 か月の上限（米ドル・正の数）。
 *   未設定なら上限なし。全利用者の合計で数える。
 * - LLM_BUDGET_TZ：日と月の区切りに使う時間帯（IANA 名。既定 Asia/Tokyo）。使用量の集計の日付もこれで切る。
 */

export interface ModelPrice {
  inputUsdPerMTok: number;
  outputUsdPerMTok: number;
}

export interface LlmUsageConfig {
  pricing: ReadonlyMap<string, ModelPrice>;
  budgetDailyUsd?: number;
  budgetMonthlyUsd?: number;
  timeZone: string;
}

export const DEFAULT_BUDGET_TZ = 'Asia/Tokyo';

function isNonNegativeNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

export function parsePricing(raw: string | undefined): Map<string, ModelPrice> {
  const pricing = new Map<string, ModelPrice>();
  if (raw === undefined || raw.trim().length === 0) {
    return pricing;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('LLM_PRICING_JSON is not valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('LLM_PRICING_JSON must be a JSON object keyed by model name');
  }
  for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
    const price = value as Partial<ModelPrice> | null;
    if (
      model.trim().length === 0 ||
      price === null ||
      typeof price !== 'object' ||
      !isNonNegativeNumber(price.inputUsdPerMTok) ||
      !isNonNegativeNumber(price.outputUsdPerMTok)
    ) {
      throw new Error(
        `LLM_PRICING_JSON entry for "${model}" needs non-negative numbers inputUsdPerMTok and outputUsdPerMTok`,
      );
    }
    pricing.set(model, { inputUsdPerMTok: price.inputUsdPerMTok, outputUsdPerMTok: price.outputUsdPerMTok });
  }
  return pricing;
}

function parseBudget(name: string, raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim().length === 0) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number (USD)`);
  }
  return value;
}

/** IANA の時間帯名か（Intl が受け付けるか）。 */
export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function parseBudgetTimeZone(raw: string | undefined): string {
  const tz = raw?.trim() || DEFAULT_BUDGET_TZ;
  if (!isValidTimeZone(tz)) {
    throw new Error(`LLM_BUDGET_TZ is not a valid IANA time zone: ${tz}`);
  }
  return tz;
}

export function loadLlmUsageConfig(env: NodeJS.ProcessEnv = process.env): LlmUsageConfig {
  return {
    pricing: parsePricing(env.LLM_PRICING_JSON),
    budgetDailyUsd: parseBudget('LLM_BUDGET_USD_DAILY', env.LLM_BUDGET_USD_DAILY),
    budgetMonthlyUsd: parseBudget('LLM_BUDGET_USD_MONTHLY', env.LLM_BUDGET_USD_MONTHLY),
    timeZone: parseBudgetTimeZone(env.LLM_BUDGET_TZ),
  };
}

/** cloud の経路（費用がかかり、予算と価格表の対象になる）か。backend は LLM_BACKEND の値。 */
const CLOUD_BACKENDS = new Set(['openai', 'anthropic', 'gemini', 'bedrock']);

export function isCloudBackend(backend: string): boolean {
  // ollama・vllm はローカル。OPENAI_BASE_URL をローカルに向けた openai も cloud として扱う（費用の安全側）。
  return CLOUD_BACKENDS.has(backend);
}

/** 推計費用（米ドル）＝(入力トークン × 入力単価 ＋ 出力トークン × 出力単価) ÷ 1,000,000。 */
export function estimateCostUsd(price: ModelPrice, promptTokens: number, completionTokens: number): number {
  return (promptTokens * price.inputUsdPerMTok + completionTokens * price.outputUsdPerMTok) / 1_000_000;
}
