import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHostnameInvokable, parseInvokableHostnames } from '../../src/lib/exapp/invokableHostnames.js';

const allows = (raw: string, host: string) => isHostnameInvokable(host, parseInvokableHostnames(raw));

test('parse: four entry kinds', () => {
  const rules = parseInvokableHostnames('["api.example.com", "*.example.org", {"regex": "app-[0-9]+\\\\.example\\\\.net"}, "*"]');
  assert.deepEqual(
    rules.map((r) => r.kind),
    ['exact', 'suffix', 'regex', 'any'],
  );
});

test('parse: unset, empty, invalid JSON or non-array allows nothing', () => {
  for (const raw of [undefined, '', '   ', '[]', 'not json', '{"regex": ".*"}', '"*"', '42', 'null']) {
    assert.deepEqual(parseInvokableHostnames(raw), [], String(raw));
    assert.equal(isHostnameInvokable('api.example.com', parseInvokableHostnames(raw)), false, String(raw));
  }
});

test('parse: unreadable entries are dropped one by one, the rest are kept', () => {
  const rules = parseInvokableHostnames(
    JSON.stringify([
      'api.example.com:8443', // ポート付き
      'https://api.example.com', // スキーム付き
      'api.example.com/path', // パス付き
      '例え.jp', // punycode でない国際化ドメイン
      '2001:db8::1', // 角括弧なしの IPv6
      '*.', // 接尾辞が空
      '*.*.example.com', // 接尾辞に *
      '*..example.com', // 空のラベル
      'a..example.com',
      '',
      '   ',
      42,
      null,
      ['nested'],
      { regex: '' },
      { regex: '   ' },
      { regex: '(' }, // 正規表現として読めない
      { regex: 1 },
      { other: 'x' },
      'ok.example.com',
    ]),
  );
  assert.deepEqual(rules, [{ kind: 'exact', hostname: 'ok.example.com' }]);
});

test('parse: entries longer than limits are dropped', () => {
  const longLabel = `${'a'.repeat(64)}.example.com`;
  const longHost = `${Array.from({ length: 50 }, () => 'abcd').join('.')}.example.com`; // 250 + 12 字
  assert.deepEqual(parseInvokableHostnames(JSON.stringify([longLabel, longHost, `*.${longLabel}`])), []);
  const okLabel = `${'a'.repeat(63)}.example.com`;
  assert.equal(parseInvokableHostnames(JSON.stringify([okLabel])).length, 1);
});

test('match: exact hostname', () => {
  assert.equal(allows('["api.example.com"]', 'api.example.com'), true);
  assert.equal(allows('["api.example.com"]', 'x.api.example.com'), false);
  assert.equal(allows('["api.example.com"]', 'example.com'), false);
});

test('match: suffix does not include the parent domain', () => {
  assert.equal(allows('["*.example.com"]', 'a.example.com'), true);
  assert.equal(allows('["*.example.com"]', 'a.b.example.com'), true);
  assert.equal(allows('["*.example.com"]', 'example.com'), false);
  assert.equal(allows('["*.example.com"]', 'badexample.com'), false);
  assert.equal(allows('["example.com", "*.example.com"]', 'example.com'), true);
});

test('match: regex is anchored to the whole hostname and case-insensitive', () => {
  const raw = JSON.stringify([{ regex: 'app-[0-9]+\\.example\\.com' }]);
  assert.equal(allows(raw, 'app-1.example.com'), true);
  assert.equal(allows(raw, 'app-42.example.com'), true);
  assert.equal(allows(raw, 'APP-7.EXAMPLE.COM'), true);
  assert.equal(allows(raw, 'xapp-1.example.com'), false);
  assert.equal(allows(raw, 'app-1.example.com.evil.test'), false);
  assert.equal(allows(raw, 'app-x.example.com'), false);
  // 全体一致：選択肢の片方だけに一致させない。
  assert.equal(allows(JSON.stringify([{ regex: 'a\\.example\\.com|b\\.example\\.com' }]), 'a.example.com.evil.test'), false);
});

test('match: "*" allows every hostname', () => {
  assert.equal(allows('["*"]', 'anything.example'), true);
});

test('match: case and trailing dot are normalized on both sides', () => {
  assert.equal(allows('["API.Example.COM."]', 'api.example.com'), true);
  assert.equal(allows('["api.example.com"]', 'API.EXAMPLE.COM.'), true);
  assert.equal(allows('["*.Example.com"]', 'A.EXAMPLE.COM.'), true);
});

test('match: IPv6 entry is written with brackets and compared without them', () => {
  assert.equal(allows('["[2001:db8::1]"]', '[2001:db8::1]'), true);
  assert.equal(allows('["[2001:db8::1]"]', '2001:db8::1'), true);
  assert.equal(allows('["[2001:db8::1]"]', '[2001:db8::2]'), false);
});

test('match: hostnames over the length limits never match, even with "*"', () => {
  assert.equal(allows('["*"]', `${'a'.repeat(64)}.example.com`), false);
  assert.equal(allows('["*"]', `${'a.'.repeat(130)}com`), false);
  assert.equal(allows('["*"]', 'a..example.com'), false);
});

// 上流の設定例と docs の例（2026-12-05 時点）に挙動を揃える。
test('upstream examples: template comments', () => {
  const only = '["api.example.com"]';
  assert.equal(allows(only, 'api.example.com'), true);
  assert.equal(allows(only, 'www.example.com'), false);

  const subs = '["*.example.com"]';
  assert.equal(allows(subs, 'api.example.com'), true);
  assert.equal(allows(subs, 'example.com'), false);

  const both = '["example.com", "*.example.com"]';
  assert.equal(allows(both, 'example.com'), true);
  assert.equal(allows(both, 'api.example.com'), true);

  // JSON の環境変数では "app-[0-9]+\\.example\\.com" と書く。
  const re = '[{"regex": "app-[0-9]+\\\\.example\\\\.com"}]';
  assert.equal(allows(re, 'app-1.example.com'), true);
  assert.equal(allows(re, 'app-42.example.com'), true);
  assert.equal(allows(re, 'app.example.com'), false);
});

test('upstream examples: registering API gateway hostnames by exact match', () => {
  const gcp = 'xxxx-0000-gateway-abcd1234.an.gateway.dev';
  const aws = 'xxxxxxxxxx.execute-api.ap-northeast-1.amazonaws.com';
  const raw = JSON.stringify([gcp, aws]);
  assert.equal(allows(raw, gcp), true);
  assert.equal(allows(raw, aws), true);
  // 同じ共有ドメインの別の（第三者の）ゲートウェイは通らない。
  assert.equal(allows(raw, 'yyyy-0000-gateway-ffff9999.an.gateway.dev'), false);
  assert.equal(allows(raw, 'yyyyyyyyyy.execute-api.ap-northeast-1.amazonaws.com'), false);
  // https:// やパスを付けた書き方は読めない項目として捨てられる。
  assert.deepEqual(parseInvokableHostnames(JSON.stringify([`https://${gcp}/invoke`])), []);
});
