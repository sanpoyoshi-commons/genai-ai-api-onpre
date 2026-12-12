import type { EndpointPolicy } from './endpointSecurity.js';
import { type InvokableHostnameRule, parseInvokableHostnames } from './invokableHostnames.js';

/**
 * ExApp 外部呼び出しの実行設定（env 由来）。api（登録・更新・複製の宛先の検査）と worker（呼び出しの
 * 直前の宛先の検査と実行）の両方が読む。宛先の検査の順は endpointSecurity.ts の冒頭の注を参照。
 *
 * - EXAPP_ALLOW_PRIVATE_ENDPOINTS：localhost/プライベート宛を許可するか（既定 false＝安全側）。
 * - EXAPP_ENDPOINT_ALLOWLIST：許可する private の宛先（host または IPv4 CIDR、カンマ区切り）。private 許可時のゲート。
 * - EXAPP_INVOKABLE_HOSTNAMES：許可する公開の宛先のホスト名（JSON の配列。書式は invokableHostnames.ts）。
 *   未設定・空・読めない時は公開の宛先をすべて拒否する。公開の宛先は https に限る。
 * - EXAPP_HTTP_TIMEOUT_MS：外部 HTTP 1 回あたりの期限（既定 30000）。ヘッダーの受信から本文を読み終えるまでの
 *   全体に掛かる（チャンクの間の空き時間ではない）。
 * - EXAPP_MAX_RESPONSE_BYTES：外部 HTTP の応答本文の上限（バイト。既定 33554432＝32MiB）。超えたら読み込みを
 *   中断し、そのジョブを error で終える。artifacts は base64 で本文に入るため、元の大きさの約 1.33 倍になる。
 * - EXAPP_ARTIFACT_THRESHOLD_BYTES：outputs テキストをストレージ退避する閾値（既定 10240＝10KB）。
 */
export interface ExAppExecConfig {
  allowPrivateEndpoints: boolean;
  endpointAllowlist: string[];
  invokableHostnames: InvokableHostnameRule[];
  httpTimeoutMs: number;
  maxResponseBytes: number;
  artifactThresholdBytes: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const DEFAULT_ARTIFACT_THRESHOLD_BYTES = 10_240;
/** ジョブ 1 件の期限に、HTTP の期限へ足す余裕（DB・ストレージの書き込みの分）。 */
const JOB_TIMEOUT_MARGIN_MS = 30_000;

function parseList(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function loadExAppExecConfig(env: NodeJS.ProcessEnv = process.env): ExAppExecConfig {
  return {
    allowPrivateEndpoints: env.EXAPP_ALLOW_PRIVATE_ENDPOINTS === 'true',
    endpointAllowlist: parseList(env.EXAPP_ENDPOINT_ALLOWLIST),
    invokableHostnames: parseInvokableHostnames(env.EXAPP_INVOKABLE_HOSTNAMES),
    httpTimeoutMs: parsePositiveInt(env.EXAPP_HTTP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    maxResponseBytes: parsePositiveInt(env.EXAPP_MAX_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE_BYTES),
    artifactThresholdBytes: parsePositiveInt(env.EXAPP_ARTIFACT_THRESHOLD_BYTES, DEFAULT_ARTIFACT_THRESHOLD_BYTES),
  };
}

/**
 * worker の ExApp ループで、ジョブ 1 件に掛ける期限。1 件のジョブが外部へ送る HTTP は 1 回なので、
 * HTTP の期限に DB とストレージの分の余裕を足す。HTTP 以外で止まっても、後ろのジョブを待たせない。
 */
export function exAppJobTimeoutMs(config: Pick<ExAppExecConfig, 'httpTimeoutMs'>): number {
  return config.httpTimeoutMs + JOB_TIMEOUT_MARGIN_MS;
}

/** 実行設定から宛先の検査の設定を取り出す。 */
export function toEndpointPolicy(config: ExAppExecConfig): EndpointPolicy {
  return {
    allowPrivateEndpoints: config.allowPrivateEndpoints,
    allowlist: config.endpointAllowlist,
    invokableHostnames: config.invokableHostnames,
  };
}

/** ExApp のジョブ 1 件を受信してよい回数の既定。受信の間隔（backoff.ts）では、ここまでがおよそ 26 時間。 */
const DEFAULT_MAX_RECEIVE_COUNT = 720;

/**
 * EXAPP_MAX_RECEIVE_COUNT：ExApp のジョブ 1 件を受信してよい回数の上限（既定 720）。worker が読む。
 * これを超えて受信したジョブは、外部を呼ばずに履歴を error にして待ち行列から消す（失敗し続ける・終わらない
 * ジョブが残り続けないように）。これより長く掛かる外部アプリを使うときは値を上げる。未設定・正の整数で
 * 読めない値は既定を使う。
 */
export function loadExAppMaxReceiveCount(env: NodeJS.ProcessEnv = process.env): number {
  return parsePositiveInt(env.EXAPP_MAX_RECEIVE_COUNT, DEFAULT_MAX_RECEIVE_COUNT);
}
