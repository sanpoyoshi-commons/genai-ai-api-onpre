import { currentRequestId } from '../../middleware/requestContext.js';
import type { LlmUsageTracker } from '../llm/usage/tracker.js';
import { isJudgeError } from './errors.js';
import type { JudgeCallOptions, JudgeLlmClient, JudgeLlmResult } from './ollamaNativeClient.js';
import type { JudgePrompt } from './prompt.js';

/**
 * 判定用 LLM の呼び出しを llm_usage に記録する包み（use_case＝judge）。判定は Ollama ネイティブの
 * 経路だけなのでローカル扱い（予算と価格表の対象外・費用 0）。トークン数は応答の
 * prompt_eval_count・eval_count を使う。プロンプトと候補の本文は記録しない。
 */
export class UsageRecordingJudgeClient implements JudgeLlmClient {
  constructor(
    private readonly inner: JudgeLlmClient,
    private readonly usage: LlmUsageTracker,
    private readonly backend = 'ollama',
    private readonly now: () => number = Date.now,
  ) {}

  async nextTokenLogprobs(
    prompt: JudgePrompt,
    model: string,
    topK: number,
    options?: JudgeCallOptions,
  ): Promise<JudgeLlmResult> {
    const startedAt = this.now();
    const base = { backend: this.backend, useCase: 'judge' as const, requestId: currentRequestId() };
    let result: JudgeLlmResult;
    try {
      result = await this.inner.nextTokenLogprobs(prompt, model, topK, options);
    } catch (err) {
      const aborted = isJudgeError(err) && err.code === 'client_abort';
      await this.usage.afterCall({
        ...base,
        model,
        status: aborted ? 'aborted' : 'failed',
        promptTokens: 0,
        completionTokens: 0,
        latencyMs: this.now() - startedAt,
      });
      throw err;
    }
    await this.usage.afterCall({
      ...base,
      model: result.model,
      status: 'succeeded',
      promptTokens: result.promptEvalCount ?? 0,
      completionTokens: result.evalCount ?? 0,
      latencyMs: this.now() - startedAt,
    });
    return result;
  }
}
