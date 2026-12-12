import type { Logger } from 'pino';
import { Agent } from 'undici';
import type { ApiKeyStore } from '../apikey/apiKeyStore.js';
import { logger } from '../logger.js';
import type { FileStorage } from '../storage/fileStorage.js';
import type { ExAppRepository } from '../../repositories/exAppRepository.js';
import type { ExecutionContext, HistoryKey, InvokeHistoryRepository } from '../../repositories/invokeHistoryRepository.js';
import type { ExAppStatusChecker, ExAppStatusResult } from '../../workers/processExAppJob.js';
import { type ExAppExecConfig, toEndpointPolicy } from './config.js';
import { assertAllowedEndpoint, EndpointNotAllowedError } from './endpointSecurity.js';
import { buildIdempotencyKey, IDEMPOTENCY_KEY_HEADER } from './idempotencyKey.js';

/**
 * ExApp 外部呼び出しの本実装（worker checkStatus seam の実体）。
 *
 * worker-centric を維持する（設計方針）：invoke ルートは 202 即返し、worker が初回 POST から polling まで担う。
 * - 初回受信（履歴に statusUrl 無し）：endpoint/apiKey/inputs を引き、SSRF 検証 →`POST {inputs}` ＋
 *   ヘッダ（x-api-key／x-user-id／Idempotency-Key）。202＋status_url なら statusUrl を永続化し done:false（以後 polling）。
 *   それ以外の 2xx は同期成功＝outputs/artifacts を取り出して done:true。>=400 は error。
 * - 以後の受信（statusUrl 永続化済み）：`GET status_url`（apiKey 付）→ COMPLETED/ERROR/継続を判定。
 * artifacts(base64)・閾値超 outputs は SeaweedFS（artifactsBucket）へ退避し、履歴には参照（s3://）を持たせる。
 *
 * プロトコルは AIアプリAPI仕様（仕様の単一の真実）に準拠。逐語移植せず仕様参照で再実装する。
 */

export interface ExAppInvokerDeps {
  exApps: Pick<ExAppRepository, 'findEndpoint'>;
  apiKeys: Pick<ApiKeyStore, 'getApiKey'>;
  histories: Pick<InvokeHistoryRepository, 'findExecution' | 'saveExternalState'>;
  storage: Pick<FileStorage, 'putObject'>;
  /** artifacts 退避先バケット（未設定時は退避せず参照のみ落とす）。 */
  artifactsBucket: string | undefined;
  config: ExAppExecConfig;
  /** テスト注入用（既定はグローバル fetch）。 */
  fetchFn?: typeof fetch;
  /** テスト注入用（既定は共有ロガーの子）。 */
  log?: Pick<Logger, 'info' | 'warn'>;
}

/** 履歴へ書き戻す outputs の構造化形（artifacts 退避時）。テキストのみは string で返す。 */
interface StructuredOutputs {
  outputs: string;
  artifacts: { displayName: string; s3Url: string }[];
}

interface ParsedBody {
  json: Record<string, unknown> | null;
  text: string;
}

const defaultLog = logger.child({ component: 'api.worker.exapp.invoker' });

/** 履歴の行に残すエラーの詳細の上限（JSON にしたときの文字数）。超えた分は切り詰める。 */
export const MAX_ERROR_DETAILS_CHARS = 4096;
/** 1 回の応答で受け付ける artifacts の件数の上限。1 件ずつの大きさは応答本文の上限で抑える。 */
export const MAX_ARTIFACTS = 20;

/**
 * 応答本文が EXAPP_MAX_RESPONSE_BYTES を超えた。再試行しても同じ応答が返るため、ジョブを error で終える。
 */
export class ExAppResponseTooLargeError extends Error {
  readonly code = 'EXAPP_RESPONSE_TOO_LARGE';
  constructor(readonly limitBytes: number) {
    super(`external app response exceeded ${limitBytes} bytes`);
    this.name = 'ExAppResponseTooLargeError';
  }
}

/**
 * エラーの詳細を、履歴の行に入れられる大きさにする。小さいものはそのまま返し、大きいものは
 * JSON の文字列の先頭だけを preview として残す。
 */
function boundDetails(details: unknown): unknown {
  if (details === undefined) {
    return undefined;
  }
  const serialized = typeof details === 'string' ? details : JSON.stringify(details);
  if (serialized === undefined || serialized.length <= MAX_ERROR_DETAILS_CHARS) {
    return details;
  }
  return { truncated: true, preview: serialized.slice(0, MAX_ERROR_DETAILS_CHARS) };
}

function errorOutputs(message: string, details?: unknown): { error: { message: string; details?: unknown } } {
  const bounded = boundDetails(details);
  return { error: bounded === undefined ? { message } : { message, details: bounded } };
}

/**
 * 相対 status_url を endpoint の origin に解決する（絶対 URL はそのまま）。
 * 解決後の origin が初回 endpoint と異なる場合は fail-closed で拒否する（異オリジン誘導・
 * `//host` 等のスキーム相対による origin 乗っ取りを塞ぐ defense-in-depth）。後段の
 * assertAllowedEndpoint（private/許可リスト）と二重で SSRF を防ぐ。拒否のエラーには URL を入れない。
 */
function resolveStatusUrl(base: URL, statusUrl: string): string {
  let resolved: URL;
  try {
    resolved = new URL(statusUrl, base);
  } catch {
    throw new EndpointNotAllowedError('EXAPP_STATUS_URL_INVALID', base.hostname);
  }
  if (resolved.origin !== base.origin) {
    throw new EndpointNotAllowedError('EXAPP_STATUS_URL_INVALID', base.hostname);
  }
  return resolved.toString();
}

/** base64 を安全に Uint8Array へ。不正は null。 */
function decodeBase64(b64: string): Uint8Array | null {
  try {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  } catch {
    return null;
  }
}

/** ストレージキーに使えない文字を除去する（パストラバーサル/区切り混入を防ぐ）。 */
function sanitizeName(name: string): string {
  return name.replace(/[^\w.-]+/g, '_').slice(0, 120) || 'file';
}

export function createExAppInvoker(deps: ExAppInvokerDeps): ExAppStatusChecker {
  const doFetch = deps.fetchFn ?? fetch;
  const log = deps.log ?? defaultLog;
  const policy = toEndpointPolicy(deps.config);

  // Node 既定 fetch(undici) の headersTimeout/bodyTimeout（各 300s 既定）は全体の期限
  // （EXAPP_HTTP_TIMEOUT_MS）より先に発火し、5 分超の長時間 ExApp（CPU 上の law-rag 等）を
  // "fetch failed" で切断する。期限の制御を AbortSignal に一本化するため、undici の各
  // タイムアウトを httpTimeoutMs に揃えた専用 dispatcher を使う。bodyTimeout はチャンクの間の
  // 空き時間の上限にすぎないため、全体の期限は request() の signal が受け持つ。
  const longTimeoutDispatcher = new Agent({
    headersTimeout: deps.config.httpTimeoutMs,
    bodyTimeout: deps.config.httpTimeoutMs,
  });

  /**
   * 1 回の HTTP を、ヘッダーの受信から本文を読み終えるまで、EXAPP_HTTP_TIMEOUT_MS の期限 1 つの下で行う。
   * 本文を少しずつ送り続ける宛先でも、期限で打ち切る。jobSignal（ジョブ全体の期限）が先に切れても打ち切る。
   * 期限切れは AbortSignal の理由を throw する（通信エラーと同じく再試行に回る）。
   */
  async function request(url: string, init: RequestInit, jobSignal: AbortSignal | undefined): Promise<{ res: Response; parsed: ParsedBody }> {
    const timeout = AbortSignal.timeout(deps.config.httpTimeoutMs);
    const signal = jobSignal ? AbortSignal.any([timeout, jobSignal]) : timeout;
    // dispatcher は Node 同梱 undici-types の RequestInit には型として無いため unknown 経由で渡す
    // （ランタイムでは Node の fetch が init.dispatcher を尊重する）。
    const res = await doFetch(url, {
      ...init,
      signal,
      dispatcher: longTimeoutDispatcher,
    } as unknown as RequestInit);
    const parsed = await readBody(res, signal);
    return { res, parsed };
  }

  /**
   * 本文を、大きさを数えながら読む。EXAPP_MAX_RESPONSE_BYTES を超えたら読み込みを中断して
   * ExAppResponseTooLargeError を投げる。signal が切れたら、ストリームを中断して signal の理由を投げる。
   */
  async function readBodyText(res: Response, signal: AbortSignal): Promise<string> {
    const limit = deps.config.maxResponseBytes;
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > limit) {
      await res.body?.cancel().catch(() => undefined);
      throw new ExAppResponseTooLargeError(limit);
    }
    if (!res.body) {
      return '';
    }
    const reader = res.body.getReader();
    // fetch の実装によらず、期限で読み込みを確実に止める（cancel で待っている read() を終わらせる）。
    const onAbort = (): void => {
      reader.cancel(signal.reason).catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      signal.throwIfAborted();
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) {
          break;
        }
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new ExAppResponseTooLargeError(limit);
        }
        chunks.push(value);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    return Buffer.concat(chunks).toString('utf8');
  }

  async function readBody(res: Response, signal: AbortSignal): Promise<ParsedBody> {
    const text = await readBodyText(res, signal);
    try {
      const json = JSON.parse(text);
      return { json: json !== null && typeof json === 'object' ? (json as Record<string, unknown>) : null, text };
    } catch {
      // JSON 不正時は text を outputs 扱い（仕様踏襲）。
      return { json: null, text };
    }
  }

  /** outputs テキストを決定する。 */
  function pickOutputsText(parsed: ParsedBody): string {
    if (parsed.json && 'outputs' in parsed.json) {
      const o = parsed.json.outputs;
      return typeof o === 'string' ? o : JSON.stringify(o);
    }
    if (parsed.json) {
      return JSON.stringify(parsed.json);
    }
    return parsed.text;
  }

  /** COMPLETED/同期成功の body から outputs/artifacts を組み立て、退避して履歴書き戻し用の値を返す。 */
  async function buildSuccess(parsed: ParsedBody, key: HistoryKey): Promise<ExAppStatusResult> {
    const text = pickOutputsText(parsed);
    const artifacts: { displayName: string; s3Url: string }[] = [];
    const createdMs = key.createdDate.getTime();

    const rawArtifacts = parsed.json?.artifacts;
    if (Array.isArray(rawArtifacts) && rawArtifacts.length > MAX_ARTIFACTS) {
      log.warn({ event: 'exapp_too_many_artifacts', count: rawArtifacts.length }, 'exapp returned too many artifacts');
      return {
        done: true,
        status: 'error',
        outputs: errorOutputs(`external app returned more than ${MAX_ARTIFACTS} artifacts`, {
          code: 'EXAPP_TOO_MANY_ARTIFACTS',
          count: rawArtifacts.length,
        }),
      };
    }
    if (Array.isArray(rawArtifacts) && deps.artifactsBucket) {
      let idx = 0;
      for (const a of rawArtifacts) {
        if (typeof a !== 'object' || a === null) continue;
        const entry = a as { contents?: unknown; display_name?: unknown };
        const displayName = typeof entry.display_name === 'string' ? entry.display_name : `artifact-${idx}`;
        const bytes = typeof entry.contents === 'string' ? decodeBase64(entry.contents) : null;
        if (!bytes) {
          idx += 1;
          continue;
        }
        const storageKey = `${key.userId}/${key.exAppId}/${createdMs}/${idx}-${sanitizeName(displayName)}`;
        await deps.storage.putObject(deps.artifactsBucket, storageKey, bytes);
        artifacts.push({ displayName, s3Url: `s3://${deps.artifactsBucket}/${storageKey}` });
        idx += 1;
      }
    } else if (Array.isArray(rawArtifacts) && rawArtifacts.length > 0) {
      log.warn({ event: 'artifacts_offload_skipped' }, 'artifacts present but ARTIFACTS_BUCKET_NAME is not configured');
    }

    // 閾値超 outputs はストレージへ退避し、参照を artifacts に積む（DB 行を小さく保つ）。
    const textBytes = Buffer.byteLength(text, 'utf8');
    if (textBytes > deps.config.artifactThresholdBytes && deps.artifactsBucket) {
      const storageKey = `${key.userId}/${key.exAppId}/${createdMs}/outputs.txt`;
      await deps.storage.putObject(deps.artifactsBucket, storageKey, new Uint8Array(Buffer.from(text, 'utf8')), 'text/plain');
      artifacts.push({ displayName: 'outputs.txt', s3Url: `s3://${deps.artifactsBucket}/${storageKey}` });
      return { done: true, status: 'success', outputs: { outputs: '', artifacts } satisfies StructuredOutputs };
    }

    if (artifacts.length > 0) {
      return { done: true, status: 'success', outputs: { outputs: text, artifacts } satisfies StructuredOutputs };
    }
    return { done: true, status: 'success', outputs: text };
  }

  async function firstPost(
    endpoint: string,
    apiKey: string | null,
    inputs: unknown,
    userId: string,
    key: HistoryKey,
    signal: AbortSignal | undefined,
  ): Promise<ExAppStatusResult> {
    const url = assertAllowedEndpoint(endpoint, policy);
    const { res, parsed } = await request(url.toString(), {
      method: 'POST',
      // 検証済み URL のみへ送る。リダイレクト追従で未検証の内部宛へ飛ぶ SSRF 抜けを塞ぐ（fail-closed）。
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-api-key': apiKey } : {}),
        'x-user-id': userId,
        // 再配信で同じ入力を POST し直しても同じ値になる。ExApp が送り直しを同じ要求として扱える。
        [IDEMPOTENCY_KEY_HEADER]: buildIdempotencyKey(key),
      },
      body: JSON.stringify({ inputs: inputs ?? {} }),
    }, signal);

    // 非同期：202＋status_url。statusUrl を解決・検証して永続化し、以後 polling へ。
    const statusUrl = typeof parsed.json?.status_url === 'string' ? parsed.json.status_url : null;
    if (res.status === 202 && statusUrl) {
      const resolved = resolveStatusUrl(url, statusUrl);
      assertAllowedEndpoint(resolved, policy);
      const requestId = typeof parsed.json?.request_id === 'string' ? parsed.json.request_id : null;
      await deps.histories.saveExternalState(key, resolved, requestId);
      log.info({ event: 'exapp_async_accepted', request_id: requestId }, 'exapp accepted (async polling)');
      return { done: false };
    }

    if (res.status >= 400) {
      log.warn({ event: 'exapp_sync_error', status_code: res.status }, 'exapp sync call returned error');
      return { done: true, status: 'error', outputs: errorOutputs(`external app returned ${res.status}`, parsed.json ?? parsed.text) };
    }

    // 同期成功。
    return buildSuccess(parsed, key);
  }

  async function pollStatus(
    statusUrl: string,
    apiKey: string | null,
    key: HistoryKey,
    signal: AbortSignal | undefined,
  ): Promise<ExAppStatusResult> {
    const url = assertAllowedEndpoint(statusUrl, policy);
    const { res, parsed } = await request(url.toString(), {
      method: 'GET',
      // リダイレクト追従による SSRF 抜けを塞ぐ（fail-closed）。
      redirect: 'error',
      headers: { ...(apiKey ? { 'x-api-key': apiKey } : {}) },
    }, signal);

    if (res.status >= 400) {
      log.warn({ event: 'exapp_poll_error', status_code: res.status }, 'exapp status poll returned error');
      return { done: true, status: 'error', outputs: errorOutputs(`status check returned ${res.status}`, parsed.json ?? parsed.text) };
    }

    const status = typeof parsed.json?.status === 'string' ? parsed.json.status : '';
    if (status === 'COMPLETED') {
      return buildSuccess(parsed, key);
    }
    if (status === 'ERROR') {
      return { done: true, status: 'error', outputs: errorOutputs('external app reported ERROR', parsed.json?.error) };
    }
    // PENDING / IN_PROGRESS / 未知 → 未完了（再配信）。
    return { done: false };
  }

  const checker: ExAppStatusChecker = async (message, _job, signal) => {
    const key: HistoryKey = {
      teamId: message.teamId,
      exAppId: message.exAppId,
      userId: message.userId,
      createdDate: new Date(message.createdDate),
    };

    const ctx: ExecutionContext | null = await deps.histories.findExecution(key);
    if (!ctx) {
      // 履歴消失（TTL 等）。再試行不能のため error 完了で打ち切る。
      return { done: true, status: 'error', outputs: errorOutputs('invoke history not found') };
    }

    try {
      const apiKey = await deps.apiKeys.getApiKey(message.teamId, message.exAppId);

      if (ctx.statusUrl) {
        return await pollStatus(ctx.statusUrl, apiKey, key, signal);
      }

      const endpoint = await deps.exApps.findEndpoint(message.teamId, message.exAppId);
      if (!endpoint) {
        return { done: true, status: 'error', outputs: errorOutputs('external app endpoint is not configured') };
      }
      return await firstPost(endpoint, apiKey, ctx.inputs, message.userId, key, signal);
    } catch (err) {
      // 大きすぎる応答は再試行しても変わらないため error 完了で打ち切る（期限切れは再試行に回す）。
      if (err instanceof ExAppResponseTooLargeError) {
        log.warn({ event: 'exapp_response_too_large', limit_bytes: err.limitBytes }, 'exapp response exceeded the size limit');
        return { done: true, status: 'error', outputs: errorOutputs(err.message, { code: err.code }) };
      }
      // SSRF 拒否は再試行しても通らないため error 完了で打ち切る。
      if (err instanceof EndpointNotAllowedError) {
        // URL の全体はクエリに鍵が入ることがあるため出さない。理由コードとホスト名だけ。
        log.warn(
          { event: 'exapp_endpoint_blocked', reason_code: err.code, host: err.host },
          'exapp endpoint blocked by SSRF guard',
        );
        return { done: true, status: 'error', outputs: errorOutputs(err.invokeMessage, { code: err.code }) };
      }
      // 通信エラー（timeout 等）は throw して runPollExAppStatus のリトライ（backoff 再配信）に委ねる。
      throw err;
    }
  };

  return checker;
}
