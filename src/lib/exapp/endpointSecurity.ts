/**
 * AI アプリ（ExApp）の宛先の検査（SSRF ガード）。登録・更新・複製の時と、worker が外へ出る直前
 * （初回の POST・status_url の取得）に同じ検査を通す。
 *
 * 検査の順：
 * 1. URL として読めない・`http:` と `https:` 以外 → 拒否。
 * 2. 利用者名やパスワードを含む・フラグメントを含む → 拒否。
 * 3. localhost・プライベート・リンクローカル・単一ラベルの宛先（ローカルの AI アプリやコンテナ名）→
 *    EXAPP_ALLOW_PRIVATE_ENDPOINTS=true かつ EXAPP_ENDPOINT_ALLOWLIST に一致する時だけ許可（http も可）。
 * 4. それ以外（公開の宛先）→ `https:` に限り、EXAPP_INVOKABLE_HOSTNAMES に一致する時だけ許可。
 *    EXAPP_INVOKABLE_HOSTNAMES が未設定・空なら公開の宛先はすべて拒否する。
 *
 * 拒否は理由コードとホスト名だけを持つ。URL の全体（クエリに鍵が入ることがある）はログにも
 * エラーの文にも出さない。
 *
 * 限界：DNS 名は解決しない（DNS rebinding は対象外）。名前が公開のドメインでも、解決先が内部の
 * アドレスなら届いてしまう。公開の宛先は許可リストで信頼できるホストに絞る。
 */

import { type InvokableHostnameRule, isHostnameInvokable, normalizeHostname } from './invokableHostnames.js';

export interface EndpointPolicy {
  allowPrivateEndpoints: boolean;
  /** private の宛先の許可リスト：host（完全一致・大小無視）または IPv4 CIDR。 */
  allowlist: string[];
  /** 公開の宛先の許可リスト（EXAPP_INVOKABLE_HOSTNAMES を読んだもの）。空なら公開の宛先はすべて拒否。 */
  invokableHostnames: readonly InvokableHostnameRule[];
}

export type EndpointRejectCode =
  | 'EXAPP_ENDPOINT_INVALID'
  | 'EXAPP_ENDPOINT_HTTPS_REQUIRED'
  | 'EXAPP_ENDPOINT_NOT_INVOKABLE'
  | 'EXAPP_ENDPOINT_PRIVATE_BLOCKED'
  | 'EXAPP_ENDPOINT_PRIVATE_NOT_ALLOWED'
  | 'EXAPP_STATUS_URL_INVALID';

/** 登録・更新・複製で宛先が拒否された時の利用者向けの文言。 */
export const ENDPOINT_REJECTED_MESSAGE = '許可されたエンドポイント以外のURLが指定されたか、URLの形式が不正です。';

/** 実行の時に宛先が拒否された時の利用者向けの文言。 */
export const ENDPOINT_REJECTED_ON_INVOKE_MESSAGE =
  '許可されたエンドポイント以外のURLが指定されたか、URLの形式が不正なためAIアプリの実行はできません。';

/** 宛先は通ったが、AI アプリの応答（status_url）が不正だった時の利用者向けの文言。 */
export const STATUS_URL_REJECTED_MESSAGE = 'AIアプリの応答（リダイレクトまたはステータスURL）が不正なため実行できません。';

/** 宛先の検査で拒否された（worker はこれを error 完了に写す）。message は理由コードとホスト名だけ。 */
export class EndpointNotAllowedError extends Error {
  readonly code: EndpointRejectCode;
  /** 拒否した宛先のホスト名（URL として読めない時は undefined）。 */
  readonly host: string | undefined;

  constructor(code: EndpointRejectCode, host?: string) {
    super(host === undefined ? `endpoint rejected: ${code}` : `endpoint rejected: ${code} (host=${host})`);
    this.name = 'EndpointNotAllowedError';
    this.code = code;
    this.host = host;
  }

  /** 利用者向けの文言（実行の時）。 */
  get invokeMessage(): string {
    return this.code === 'EXAPP_STATUS_URL_INVALID' ? STATUS_URL_REJECTED_MESSAGE : ENDPOINT_REJECTED_ON_INVOKE_MESSAGE;
  }
}

type Ipv4 = [number, number, number, number];

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function parseIpv4(host: string): Ipv4 | null {
  const m = IPV4_RE.exec(host);
  if (!m) {
    return null;
  }
  const octets: Ipv4 = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return octets.every((o) => o >= 0 && o <= 255) ? octets : null;
}

function ipv4ToInt(octets: Ipv4): number {
  return ((octets[0] << 24) >>> 0) + (octets[1] << 16) + (octets[2] << 8) + octets[3];
}

function isPrivateIpv4(octets: Ipv4): boolean {
  const [a, b] = octets;
  if (a === 127) return true; // loopback 127.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 169 && b === 254) return true; // link-local 169.254.0.0/16
  if (a === 0) return true; // 0.0.0.0/8
  return false;
}

/** host が localhost/プライベート/単一ラベル内部ホストか（＝private の宛先として扱うか）。 */
export function isLocalOrPrivateHost(host: string): boolean {
  const h = normalizeHostname(host); // 小文字・IPv6 の角括弧と末尾の `.` を外す
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === 'host.docker.internal') return true;
  // IPv6 ループバック/未指定/IPv4 射影(::ffff:0:0/96)/ユニークローカル(fc00::/7)/リンクローカル(fe80::/10)。
  if (h === '::1' || h === '::') return true;
  if (h.startsWith('::ffff:')) return true;
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  const octets = parseIpv4(h);
  if (octets) {
    return isPrivateIpv4(octets);
  }
  // ドットを含まない単一ラベル＝Docker 内部コンテナ名等の内部ホストとみなす。
  if (!h.includes('.')) return true;
  return false;
}

/** private の許可リストの項目（host 完全一致 or IPv4 CIDR）に host が一致するか。 */
function matchesAllowlist(host: string, allowlist: string[]): boolean {
  const h = normalizeHostname(host);
  const hostOctets = parseIpv4(h);
  for (const rawEntry of allowlist) {
    const entry = rawEntry.toLowerCase();
    if (entry.includes('/')) {
      // IPv4 CIDR。host が IPv4 のときのみ照合。
      const [net, bitsRaw] = entry.split('/');
      const netOctets = net ? parseIpv4(net) : null;
      const bits = Number(bitsRaw);
      if (!hostOctets || !netOctets || !Number.isInteger(bits) || bits < 0 || bits > 32) {
        continue;
      }
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      if ((ipv4ToInt(hostOctets) & mask) === (ipv4ToInt(netOctets) & mask)) {
        return true;
      }
    } else if (normalizeHostname(entry) === h) {
      return true;
    }
  }
  return false;
}

/**
 * 宛先の URL を検査し、許可された URL を返す（検査の順はファイル冒頭の注）。
 * 拒否は EndpointNotAllowedError（理由コードとホスト名だけを持つ）。
 */
export function assertAllowedEndpoint(rawUrl: string, policy: EndpointPolicy): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_INVALID');
  }
  const host = normalizeHostname(url.hostname);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_INVALID', host);
  }
  // `#` だけの空のフラグメントは url.hash が空になるため、元の文字列でも見る。
  if (url.username !== '' || url.password !== '' || url.hash !== '' || rawUrl.includes('#')) {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_INVALID', host);
  }
  if (host.length === 0) {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_INVALID');
  }
  if (isLocalOrPrivateHost(host)) {
    if (!policy.allowPrivateEndpoints) {
      throw new EndpointNotAllowedError('EXAPP_ENDPOINT_PRIVATE_BLOCKED', host);
    }
    if (!matchesAllowlist(host, policy.allowlist)) {
      throw new EndpointNotAllowedError('EXAPP_ENDPOINT_PRIVATE_NOT_ALLOWED', host);
    }
    return url;
  }
  if (url.protocol !== 'https:') {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_HTTPS_REQUIRED', host);
  }
  if (!isHostnameInvokable(host, policy.invokableHostnames)) {
    throw new EndpointNotAllowedError('EXAPP_ENDPOINT_NOT_INVOKABLE', host);
  }
  return url;
}
