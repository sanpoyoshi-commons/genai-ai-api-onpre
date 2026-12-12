import type { RequestHandler } from 'express';
import { endDisconnectedResponse, watchClientDisconnect } from '../../lib/http/clientDisconnect.js';
import { createApiHandler } from '../../lib/http/createApiHandler.js';
import { modelNotAllowedAsBadRequest, resolveTextModel } from '../../lib/llm/models.js';
import { parseBody } from '../../lib/http/validation.js';
import type { PredictDeps } from './deps.js';
import { predictSchema } from './schemas.js';

/**
 * predict（POST /predict、MIT 移植）。非ストリーミング推論。モデルを解決し LLM seam で生成、本文を返す。
 * 上流は応答文字列を JSON.stringify して返す（HTTP body は JSON 文字列リテラル）。本リポは res.json で
 * 同形（"..."）になる。モデル不許可は 400。
 * 利用者が応答の前に接続を切ったら、LLM への要求を中断し、何も書かずに閉じる。
 */
export function createPredictHandler(deps: PredictDeps): RequestHandler {
  return createApiHandler(async ({ req, res, log }) => {
    const { model, messages, id, temperature } = parseBody(predictSchema, req.body);

    let resolvedModel: string;
    try {
      resolvedModel = resolveTextModel(model);
    } catch (error) {
      modelNotAllowedAsBadRequest(error);
    }

    // 利用者が切ったら LLM への要求も止める（応答を受け取る相手がいないのに推論を続けない）。
    const disconnect = watchClientDisconnect(res);
    try {
      const text = await deps.llm.generate({
        model: resolvedModel,
        messages,
        requestId: id,
        temperature,
        signal: disconnect.signal,
        useCase: 'predict',
      });
      return { status: 200, body: text };
    } catch (error) {
      if (disconnect.signal.aborted) {
        log.info({ event: 'predict_client_aborted' }, 'predict request aborted by client');
        endDisconnectedResponse(res);
        return { status: 499 };
      }
      throw error;
    } finally {
      disconnect.dispose();
    }
  });
}
