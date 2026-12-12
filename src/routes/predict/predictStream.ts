import type { RequestHandler } from 'express';
import { endDisconnectedResponse, watchClientDisconnect } from '../../lib/http/clientDisconnect.js';
import { createApiHandler } from '../../lib/http/createApiHandler.js';
import { isModelNotAllowedError, resolveTextModel, MODEL_NOT_ALLOWED_MESSAGE } from '../../lib/llm/models.js';
import { streamingChunkLine } from '../../lib/llm/streaming.js';
import { isLlmUsageBlockedError, type LlmUsageReport } from '../../lib/llm/usage/tracker.js';
import { parseBody } from '../../lib/http/validation.js';
import type { PredictDeps } from './deps.js';
import { predictSchema } from './schemas.js';

/**
 * predictStream（POST /predict/stream、MIT 移植）。ストリーミング推論を JSONL（chunked）で流す。
 *
 * 上流は非ルート（Lambda response streaming）。ローカルは /api（requireAuth 内側）の Express ルートとして
 * 公開し、createApiHandler 経由で auth/log/エラー funnel を共有する。本文を res へ直接 chunked 書き出しするため、
 * 戻り値 {status:200} は headersSent により createApiHandler 側で整形スキップされる。
 * モデル不許可は 400 にせず、上流同様にエラーチャンク（stopReason:'error'）をストリームへ書いて 200 で閉じる。
 * ストリーム開始後の他例外は error チャンクを書いて閉じる（headersSent 後は status を変えられないため）。
 * 利用者が途中で接続を切ったら、LLM への要求を中断し、error チャンクも書かずに閉じる。
 */
export function createPredictStreamHandler(deps: PredictDeps): RequestHandler {
  return createApiHandler(async ({ req, res, log }) => {
    const { model, messages, id, temperature } = parseBody(predictSchema, req.body);

    // モデル解決はストリーム開始前。不許可は専用エラーチャンクで握る（上流 writeModelNotAllowedStream 相当）。
    let resolvedModel: string;
    try {
      resolvedModel = resolveTextModel(model);
    } catch (error) {
      if (isModelNotAllowedError(error)) {
        res.status(200).type('application/json');
        res.write(streamingChunkLine({ text: MODEL_NOT_ALLOWED_MESSAGE, stopReason: 'error' }));
        res.end();
        return { status: 200 };
      }
      throw error;
    }

    // 利用者が切ったら LLM への要求も止める（ストリームは放っておくと生成が終わるまでバックエンドを使う）。
    const disconnect = watchClientDisconnect(res);
    res.status(200).type('application/json');
    // 終わった時の使用量（記録が有効な時だけ届く）。最後に {"text":"","usage":{…}} の 1 行で返す。
    let usage: LlmUsageReport | undefined;
    try {
      for await (const token of deps.llm.generateStream({
        model: resolvedModel,
        messages,
        requestId: id,
        temperature,
        signal: disconnect.signal,
        useCase: 'predict_stream',
        onUsage: (report) => {
          usage = report;
        },
      })) {
        if (disconnect.signal.aborted) {
          // ループを抜けると生成器が閉じられ、背後のストリームも閉じる。
          break;
        }
        res.write(streamingChunkLine({ text: token }));
      }
    } catch (error) {
      if (disconnect.signal.aborted) {
        log.info({ event: 'predict_stream_client_aborted' }, 'predict stream aborted by client');
        endDisconnectedResponse(res);
        return { status: 499 };
      }
      if (!res.headersSent && isModelNotAllowedError(error)) {
        res.write(streamingChunkLine({ text: MODEL_NOT_ALLOWED_MESSAGE, stopReason: 'error' }));
        res.end();
        return { status: 200 };
      }
      // cloud の予算超え・価格表に無いモデルで開始前に止めた時も、モデル不許可と同じエラーチャンクで返す。
      if (!res.headersSent && isLlmUsageBlockedError(error)) {
        log.warn({ event: 'predict_stream_blocked', reason_code: error.code }, 'predict stream blocked before start');
        res.write(streamingChunkLine({ text: error.message, stopReason: 'error' }));
        res.end();
        return { status: 200 };
      }
      // ストリーム開始後の例外：status は変えられないため error チャンクで閉じる。
      res.write(streamingChunkLine({ text: '', stopReason: 'error' }));
      res.end();
      return { status: 200 };
    } finally {
      disconnect.dispose();
    }

    if (disconnect.signal.aborted) {
      log.info({ event: 'predict_stream_client_aborted' }, 'predict stream aborted by client');
      endDisconnectedResponse(res);
      return { status: 499 };
    }
    if (usage) {
      res.write(streamingChunkLine({ text: '', usage }));
    }
    res.end();
    return { status: 200 };
  });
}
