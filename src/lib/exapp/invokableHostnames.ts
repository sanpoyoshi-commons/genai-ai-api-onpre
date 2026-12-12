/**
 * 公開の宛先（インターネット上の AI アプリ）として呼び出してよいホスト名の許可リスト。
 *
 * 書式（環境変数 EXAPP_INVOKABLE_HOSTNAMES）は JSON の配列で、項目は次の 4 種：
 * - `"api.example.com"`：ホスト名の完全一致
 * - `"*.example.com"`：接尾辞の一致（`a.example.com` は一致、親の `example.com` 自体は一致しない）
 * - `{"regex": "app-[0-9]+\\.example\\.com"}`：ホスト名の全体に `^(?:...)$` で一致（大小無視）
 * - `"*"`：すべてのホスト名
 *
 * 文字列の項目にはホスト名だけを書く（スキーム・パス・ポートは書けない。ポートでは絞れず、どのポートにも
 * 一致する）。国際化ドメインは punycode（`xn--...`）、IPv6 は角括弧付き（`[2001:db8::1]`）で書く。
 *
 * 既定は安全側：未設定・空・JSON として読めない・配列でない時は「何も許さない」。読めない項目は 1 つずつ
 * 捨て、残りは使う。比べる前にホスト名を小文字にし、IPv6 の角括弧と末尾の `.` を外す。全体 253 字・
 * ラベル 63 字を超えるもの、空のラベルを含むものは一致させない。
 *
 * 注意：
 * - `*.` と regex は、配下のサブドメインをすべて自分で管理しているドメインにだけ使う。誰でもサブドメインを
 *   作れる共有のドメイン（例 `*.execute-api.<region>.amazonaws.com`・`*.gateway.dev`）をまとめて許可すると、
 *   第三者が用意した宛先まで呼び出せてしまう。その場合は完全一致で列挙する。
 * - regex では量指定子を入れ子にしない（例 `(.*\.)*example\.com`）。照合の時間が長いホスト名で急増する。
 */

export type InvokableHostnameRule =
  | { kind: 'any' }
  | { kind: 'exact'; hostname: string }
  | { kind: 'suffix'; suffix: string }
  | { kind: 'regex'; pattern: RegExp };

const MAX_HOSTNAME_LENGTH = 253;
const MAX_LABEL_LENGTH = 63;

/** 比較用にホスト名を正規化する（小文字・IPv6 の角括弧と末尾の `.` を外す）。 */
export function normalizeHostname(hostname: string): string {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) {
    h = h.slice(1, -1);
  }
  return h.replace(/\.+$/, '');
}

function isWithinLengthLimits(hostname: string): boolean {
  if (hostname.length === 0 || hostname.length > MAX_HOSTNAME_LENGTH) {
    return false;
  }
  return hostname.split('.').every((label) => label.length > 0 && label.length <= MAX_LABEL_LENGTH);
}

/**
 * 項目の値がホスト名だけで書かれているか。URL として解いたホスト名が、値を正規化したものと一致する時だけ
 * 正しいとする（ポート・スキーム・パス付きや、punycode でない国際化ドメインは食い違うので捨てる）。
 */
function isCanonicalHostname(value: string): boolean {
  const normalized = normalizeHostname(value);
  if (!isWithinLengthLimits(normalized) || normalized.includes('*')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(`https://${value.trim()}/`);
  } catch {
    return false;
  }
  return normalizeHostname(parsed.hostname) === normalized;
}

function parseRule(entry: unknown): InvokableHostnameRule | null {
  if (typeof entry === 'string') {
    const value = entry.trim();
    if (value.length === 0) {
      return null;
    }
    if (value === '*') {
      return { kind: 'any' };
    }
    if (value.startsWith('*.')) {
      const rest = value.slice(2);
      if (!isCanonicalHostname(rest) || !isCanonicalHostname(`a.${rest}`)) {
        return null;
      }
      return { kind: 'suffix', suffix: normalizeHostname(rest) };
    }
    return isCanonicalHostname(value) ? { kind: 'exact', hostname: normalizeHostname(value) } : null;
  }
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    const raw = (entry as { regex?: unknown }).regex;
    if (typeof raw !== 'string') {
      return null;
    }
    const source = raw.trim();
    if (source.length === 0) {
      return null;
    }
    try {
      new RegExp(source);
      return { kind: 'regex', pattern: new RegExp(`^(?:${source})$`, 'i') };
    } catch {
      return null;
    }
  }
  return null;
}

/** EXAPP_INVOKABLE_HOSTNAMES の値を規則の一覧に読む。読めない時は空（＝何も許さない）。 */
export function parseInvokableHostnames(raw: string | undefined): InvokableHostnameRule[] {
  if (raw === undefined || raw.trim().length === 0) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  const rules: InvokableHostnameRule[] = [];
  for (const entry of parsed) {
    const rule = parseRule(entry);
    if (rule) {
      rules.push(rule);
    }
  }
  return rules;
}

/** ホスト名が許可リストのどれかに一致するか。 */
export function isHostnameInvokable(hostname: string, rules: readonly InvokableHostnameRule[]): boolean {
  const h = normalizeHostname(hostname);
  if (!isWithinLengthLimits(h)) {
    return false;
  }
  for (const rule of rules) {
    switch (rule.kind) {
      case 'any':
        return true;
      case 'exact':
        if (h === rule.hostname) return true;
        break;
      case 'suffix':
        if (h.length > rule.suffix.length + 1 && h.endsWith(`.${rule.suffix}`)) return true;
        break;
      case 'regex':
        if (rule.pattern.test(h)) return true;
        break;
    }
  }
  return false;
}
