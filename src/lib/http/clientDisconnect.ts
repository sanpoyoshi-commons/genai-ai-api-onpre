import type { Response } from 'express';

/**
 * 利用者が接続を切ったことを AbortSignal にする（LLM・画像生成など、重いバックエンドを呼ぶルート用）。
 *
 * 切断のあとも処理を続けると、応答を受け取る相手がいないのに共有のバックエンドを使い続ける
 * （ストリームでない呼び出しはタイムアウトまで、ストリームは生成が終わるまで）。これを止めるため、
 * `res` の `close` で signal を abort し、ルートはそれをバックエンドへの呼び出しに渡す。
 *
 * `close` は応答を書き終えたあとにも出る。`writableEnded` が立っていれば正常な終わりなので abort しない。
 * 判定ルート（src/routes/judge/handler.ts）と同じ判定の仕方。
 */
export interface ClientDisconnect {
  /** 利用者が応答の途中で接続を切ったら abort される。 */
  readonly signal: AbortSignal;
  /** `close` の購読をやめる（ハンドラの finally で呼ぶ）。 */
  dispose(): void;
}

export function watchClientDisconnect(res: Response): ClientDisconnect {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  };
  res.on('close', onClose);
  return {
    signal: controller.signal,
    dispose: () => {
      res.off('close', onClose);
    },
  };
}

/**
 * 切断済みの応答を、何も書かずに閉じる。受け取る相手がいないため status も本文も意味がない。
 * 切断済みのソケットへの遅れた書き込みのエラーは握りつぶす（プロセスを落とさないため）。
 * 呼んだあとは `res.headersSent` が立つので、共通のハンドラは応答を整形しない。
 */
export function endDisconnectedResponse(res: Response): void {
  res.on('error', () => {
    /* 切断済みソケットへの書き込みエラーは無視する。 */
  });
  if (!res.writableEnded) {
    res.end();
  }
}
