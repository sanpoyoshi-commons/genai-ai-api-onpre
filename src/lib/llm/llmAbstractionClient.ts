import type { LLMAdapter } from '../../llm/adapters/base.js';
import { isLLMError } from '../../llm/errors.js';
import { createLlmAdapter } from '../../llm/factory.js';
import type { ChatOutput, ContentBlock, Message } from '../../llm/types.js';
import { getRequestLogger } from '../../middleware/requestContext.js';
import type { UnrecordedMessage } from '../../types/genaiWeb.js';
import { hasAttachments, renderAttachmentsForMessages } from '../attachments/index.js';
import { createByteFallbackDecoder, decodeByteFallback } from './byteFallback.js';
import type { LlmClient, LlmGenerateInput } from './llmClient.js';
import { isCloudBackend } from './usage/config.js';
import type { LlmUsageTracker } from './usage/tracker.js';

/**
 * LlmClient seam の実装＝LLM 抽象化レイヤーへの委譲ブリッジ。
 *
 * skeleton 実装を置き換える。seam（generate/generateStream）を維持し背後に抽象化レイヤーの
 * LLMAdapter（chat/chatStream）を置くため predict 群は無改修。上流 UnrecordedMessage は
 * 抽象化レイヤーの Message へ text 中心で写像（multimodal は現状スコープ外）。三段境界は
 * chatStream(ChatChunk.text_delta) → 本 generateStream(string yield) → predictStream の streamingChunkLine(JSONL)。
 * アダプタは lazy 生成（未配線でも app 起動可・初回使用時に config 解決＝KeycloakIdpClient と同方式）。
 * adapterFactory は注入可能（unit は fake adapter 注入）。
 */
/**
 * 既定サンプリング温度を env から解決する。LLM_DEFAULT_TEMPERATURE が未設定/不正なら undefined
 * （＝バックエンド既定。ollama OpenAI 互換は 1.0）。0〜2 の範囲のみ採用する。
 * ダイアグラム等の構造化出力では 0.2 程度に下げると mermaid 書式の遵守が安定する。
 */
function readDefaultTemperature(): number | undefined {
  const raw = process.env.LLM_DEFAULT_TEMPERATURE?.trim();
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > 2) {
    return undefined;
  }
  return value;
}

export class LlmAbstractionClient implements LlmClient {
  private adapter?: LLMAdapter;

  constructor(
    private readonly adapterFactory: () => LLMAdapter = () => createLlmAdapter(),
    private readonly defaultTemperature: number | undefined = readDefaultTemperature(),
    /** 使用量の記録と cloud の予算上限（無ければ記録しない）。 */
    private readonly usage?: LlmUsageTracker,
  ) {}

  private get(): LLMAdapter {
    if (!this.adapter) {
      this.adapter = this.adapterFactory();
    }
    return this.adapter;
  }

  /** 呼び出しの終わりに使用量を記録し、onUsage へ渡す（tracker が無ければ何もしない）。 */
  private async finish(
    input: LlmGenerateInput,
    backend: string,
    status: 'succeeded' | 'failed' | 'aborted',
    startedAt: number,
    tokens: { prompt: number; completion: number } = { prompt: 0, completion: 0 },
  ): Promise<void> {
    if (!this.usage) {
      return;
    }
    const report = await this.usage.afterCall({
      backend,
      model: input.model,
      useCase: input.useCase,
      requestId: input.requestId,
      status,
      promptTokens: tokens.prompt,
      completionTokens: tokens.completion,
      latencyMs: Date.now() - startedAt,
    });
    if (status === 'succeeded') {
      input.onUsage?.(report);
    }
  }

  async generate(input: LlmGenerateInput): Promise<string> {
    const adapter = this.get();
    const log = getRequestLogger().child({
      component: `api.llm.${adapter.backend}`,
      model: input.model,
    });
    // cloud の経路は、価格表と予算を確かめてから呼ぶ（止める時は blocked を記録して投げる）。
    await this.usage?.beforeCall({
      backend: adapter.backend,
      model: input.model,
      useCase: input.useCase,
      requestId: input.requestId,
    });
    const startedAt = Date.now();
    log.debug({ event: 'llm_call_started' }, 'llm call started');
    let output: ChatOutput;
    // 送った入力（usage が届かなかった cloud の呼び出しの見積もりに使う。本文は残さない）。
    let sent: Message[] | undefined;
    try {
      sent = await toMessages(input.messages, adapter.supportsImages === true);
      output = await adapter.chat({
        model: input.model,
        messages: sent,
        requestId: input.requestId,
        temperature: input.temperature ?? this.defaultTemperature,
        signal: input.signal,
      });
    } catch (err) {
      // usage は届いていない。cloud なら文字数から見積もって予算に数える（generate の出力は 0）。
      const estimate = estimateUnreportedTokens(adapter.backend, sent, 0);
      if (isAbortedError(err)) {
        log.info(
          { event: 'llm_call_aborted', latency_ms: Date.now() - startedAt, ...estimate.logFields },
          'llm call aborted',
        );
        await this.finish(input, adapter.backend, 'aborted', startedAt, estimate.tokens);
        throw err;
      }
      await this.finish(input, adapter.backend, 'failed', startedAt, estimate.tokens);
      log.error(
        {
          event: 'llm_call_failed',
          latency_ms: Date.now() - startedAt,
          ...estimate.logFields,
          error: { message: err instanceof Error ? err.message : String(err) },
        },
        'llm call failed',
      );
      throw err;
    }
    // トークン数はログと使用量の表に残す（OTel の名前には写さない）。本文は残さない。
    const tokens = { prompt: output.usage.promptTokens, completion: output.usage.completionTokens };
    log.info({ event: 'llm_call_succeeded', latency_ms: Date.now() - startedAt, tokens }, 'llm call succeeded');
    await this.finish(input, adapter.backend, 'succeeded', startedAt, tokens);
    // バイトフォールバック表記（`<0xE3><0x80><0x80>` 等）が混ざる語彙があるためここで復号する。
    return decodeByteFallback(contentToString(output.message.content));
  }

  async *generateStream(input: LlmGenerateInput): AsyncIterable<string> {
    const adapter = this.get();
    const log = getRequestLogger().child({
      component: `api.llm.${adapter.backend}`,
      model: input.model,
    });
    await this.usage?.beforeCall({
      backend: adapter.backend,
      model: input.model,
      useCase: input.useCase,
      requestId: input.requestId,
    });
    const startedAt = Date.now();
    log.debug({ event: 'llm_call_started', streaming: true }, 'llm stream started');
    // usage はストリームの最後のチャンクで届く。届かずに終わった時は、cloud なら文字数から見積もる。
    const tokens = { prompt: 0, completion: 0 };
    let usageReceived = false;
    let sent: Message[] | undefined;
    // 利用者に送った文字数（見積もりの出力トークン数）。
    let sentChars = 0;
    const unreported = () =>
      usageReceived ? { tokens, logFields: {} } : estimateUnreportedTokens(adapter.backend, sent, sentChars);
    // 呼び出し側がループを抜けると、ここで止まったまま finally だけが走る。その時は aborted として残す。
    let settled = false;
    try {
      sent = await toMessages(input.messages, adapter.supportsImages === true);
      const stream = adapter.chatStream({
        model: input.model,
        messages: sent,
        requestId: input.requestId,
        temperature: input.temperature ?? this.defaultTemperature,
        signal: input.signal,
      });
      // チャンク境界でバイトトークン列が分断されても復号できるよう逐次復号器を挟む。
      const bytes = createByteFallbackDecoder();
      for await (const chunk of stream) {
        if (chunk.type === 'text_delta') {
          const text = bytes.push(chunk.text);
          if (text) {
            sentChars += countChars(text);
            yield text;
          }
        } else if (chunk.type === 'usage') {
          usageReceived = true;
          tokens.prompt = chunk.usage.promptTokens;
          tokens.completion = chunk.usage.completionTokens;
        } else if (chunk.type === 'error') {
          // アダプタが error チャンクで返す経路（throw 経路は下の catch が握る）。
          throw chunk.error;
        }
      }
      const tail = bytes.flush();
      if (tail) {
        sentChars += countChars(tail);
        yield tail;
      }
      log.info(
        { event: 'llm_call_succeeded', streaming: true, latency_ms: Date.now() - startedAt, tokens },
        'llm stream succeeded',
      );
      settled = true;
      await this.finish(input, adapter.backend, 'succeeded', startedAt, tokens);
    } catch (err) {
      settled = true;
      const estimate = unreported();
      if (isAbortedError(err)) {
        log.info(
          { event: 'llm_call_aborted', streaming: true, latency_ms: Date.now() - startedAt, ...estimate.logFields },
          'llm stream aborted',
        );
        await this.finish(input, adapter.backend, 'aborted', startedAt, estimate.tokens);
        throw err;
      }
      await this.finish(input, adapter.backend, 'failed', startedAt, estimate.tokens);
      log.error(
        {
          event: 'llm_call_failed',
          streaming: true,
          latency_ms: Date.now() - startedAt,
          ...estimate.logFields,
          error: { message: err instanceof Error ? err.message : String(err) },
        },
        'llm stream failed',
      );
      throw err;
    } finally {
      if (!settled) {
        // 呼び出し側がループを抜けた（利用者の切断など）。
        const estimate = unreported();
        log.info(
          { event: 'llm_call_aborted', streaming: true, latency_ms: Date.now() - startedAt, ...estimate.logFields },
          'llm stream closed by caller',
        );
        await this.finish(input, adapter.backend, 'aborted', startedAt, estimate.tokens);
      }
    }
  }
}

/**
 * 上流 UnrecordedMessage[] → 抽象化レイヤーの Message[]（text 中心。llmType/trace は渡さない）。
 *
 * 添付（extraData）がある場合だけ、取り出した中身を `<documents>` ブロックにして本文の前に置く
 * （src/lib/attachments）。**添付が無い呼び出し（predictTitle / RAG / Code Interpreter / 法令 RAG / 判定）は
 * 従来と1バイトも変わらない**——下の早期 return がその保証で、回帰テストで固定している。
 * 文字数の合計の上限は**リクエスト全体**で数えるため、メッセージを1つずつではなくまとめて渡す。
 * 画像は経路が対応を表明しているとき（`LLMAdapter.supportsImages`）だけ image ブロックとして渡し、
 * そうでなければ添付の層が注記へ振り替える（黙って落とさない）。
 * ストリーミングでも最初の yield より前に解決するため、`predictStream` が 200 を書く前に済む。
 */
async function toMessages(messages: UnrecordedMessage[], imagesSupported: boolean): Promise<Message[]> {
  if (!hasAttachments(messages)) {
    return messages.map((m) => ({ role: m.role, content: m.content }));
  }
  const attachments = await renderAttachmentsForMessages(messages, undefined, { imagesSupported });
  return messages.map((m, i) => {
    const { documents = '', images = [] } = attachments[i] ?? {};
    const text = documents ? `${documents}\n\n${m.content}` : m.content;
    if (images.length === 0) {
      // 画像が無ければ content は文字列のまま（アダプタの写像も従来どおりになる）。
      return { role: m.role, content: text };
    }
    // 資料 → 画像 → 質問 の順に並べる（質問が末尾にある方が追従が安定する）。
    const blocks: ContentBlock[] = [];
    if (documents) {
      blocks.push({ type: 'text', text: documents });
    }
    for (const image of images) {
      blocks.push({ type: 'image', mediaType: image.mediaType, data: image.data });
    }
    blocks.push({ type: 'text', text: m.content });
    return { role: m.role, content: blocks };
  });
}

/**
 * usage が届かずに終わった呼び出しのトークン数の見積もり。
 *
 * cloud の経路だけ、1 トークン≒1 文字として数える（日本語では実際より多めになり、予算には安全側）。
 * 入力＝送ったメッセージのテキストの文字数の合計（添付から取り出した資料を含む）＋画像 1 枚につき
 * ESTIMATED_TOKENS_PER_IMAGE、
 * 出力＝利用者に送った文字数の合計。ローカルの経路は費用が無いので 0 のまま。
 * 見積もった時はログに tokens_estimated: true を付ける（本文は残さない）。
 */
function estimateUnreportedTokens(
  backend: string,
  sent: Message[] | undefined,
  completionChars: number,
): { tokens: { prompt: number; completion: number }; logFields: { tokens_estimated?: true } } {
  if (!isCloudBackend(backend)) {
    return { tokens: { prompt: 0, completion: 0 }, logFields: {} };
  }
  let prompt = 0;
  for (const m of sent ?? []) {
    prompt += countChars(contentToString(m.content));
    if (typeof m.content !== 'string') {
      prompt += m.content.filter((b) => b.type === 'image').length * ESTIMATED_TOKENS_PER_IMAGE;
    }
  }
  return { tokens: { prompt, completion: completionChars }, logFields: { tokens_estimated: true } };
}

/**
 * 見積もりで画像 1 枚に当てるトークン数。安全側の近似：実際の数はプロバイダと解像度で変わるが、
 * 主なクラウドの 1 枚あたりの上限に近い値を取り、予算に少なく数えないようにする。
 */
export const ESTIMATED_TOKENS_PER_IMAGE = 1_600;

/** 文字数（UTF-16 の長さではなくコードポイントで数える）。 */
function countChars(text: string): number {
  let n = 0;
  for (const _ of text) {
    n++;
  }
  return n;
}

/** 呼び出し側の中断で止まったか（失敗ではないので error ではなく info で残す）。 */
function isAbortedError(err: unknown): boolean {
  return isLLMError(err) && err.code === 'ABORTED';
}

function contentToString(content: Message['content']): string {
  if (typeof content === 'string') {
    return content;
  }
  return content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}
