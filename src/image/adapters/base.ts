import type { ImageGenRequest } from '../types.js';

/** generate の呼び出しごとの指定。 */
export interface ImageGenerateOptions {
  /** 呼び出し側の中断（利用者の切断等）。abort されたら待つのをやめ、code=ABORTED の ImageError を投げる。 */
  signal?: AbortSignal;
}

/**
 * 画像生成アダプタの抽象 IF（LLMAdapter と対称）。
 *
 * factory が IMAGE_BACKEND に応じた実装を返す。正規化リクエスト（ImageGenRequest）を受け取り、経路 API へ写して
 * base64 画像 1 枚を返す。SourceImageParams → ImageGenRequest の写像は paramMapper の責務（経路非依存）。
 */
export interface ImageAdapter {
  readonly backend: string;
  /** 画像を生成し base64 文字列で返す。 */
  generate(request: ImageGenRequest, options?: ImageGenerateOptions): Promise<string>;
}
