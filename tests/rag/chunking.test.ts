import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CHUNK_OPTIONS, DEFAULT_SEPARATORS, chunkDocument } from '../../src/lib/rag/chunking.js';

test('見出しで一次分割し headerPath を積む', () => {
  const text = '# 章1\n本文A\n## 節1.1\n本文B';
  const chunks = chunkDocument(text, { maxChunkSize: 1000, chunkOverlap: 0, separators: DEFAULT_SEPARATORS });
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.headerPath, '章1');
  assert.equal(chunks[0]?.text, '本文A');
  assert.equal(chunks[0]?.index, 0);
  assert.equal(chunks[1]?.headerPath, '章1 > 節1.1');
  assert.equal(chunks[1]?.text, '本文B');
  assert.equal(chunks[1]?.index, 1);
});

test('同レベル見出しでスタックが正しく入れ替わる', () => {
  const text = '## A\na\n## B\nb';
  const chunks = chunkDocument(text, { maxChunkSize: 1000, chunkOverlap: 0, separators: DEFAULT_SEPARATORS });
  assert.deepEqual(
    chunks.map((c) => c.headerPath),
    ['A', 'B'],
  );
});

test('max を超えるセクションは Recursive 二次分割され各チャンクが max 以内', () => {
  const sentence = `${'あ'.repeat(50)}。`;
  const body = sentence.repeat(10);
  const chunks = chunkDocument(body, { maxChunkSize: 100, chunkOverlap: 10, separators: DEFAULT_SEPARATORS });
  assert.ok(chunks.length > 1, 'should split into multiple chunks');
  for (const c of chunks) {
    assert.ok(c.text.length <= 100, `chunk length ${c.text.length} exceeds max`);
  }
});

test('見出し無し文書は 1 セクションとして扱う（フォールバック）', () => {
  const chunks = chunkDocument('ただのテキスト', {
    maxChunkSize: 1000,
    chunkOverlap: 0,
    separators: DEFAULT_SEPARATORS,
  });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.headerPath, undefined);
  assert.equal(chunks[0]?.text, 'ただのテキスト');
});

test('空白のみは空配列', () => {
  assert.deepEqual(chunkDocument('   \n  ', DEFAULT_CHUNK_OPTIONS), []);
});

test('日本語句読点 separators で読点・句点境界に割れる', () => {
  const body = `${'x'.repeat(60)}、${'y'.repeat(60)}。${'z'.repeat(60)}`;
  const chunks = chunkDocument(body, { maxChunkSize: 80, chunkOverlap: 0, separators: DEFAULT_SEPARATORS });
  assert.ok(chunks.length >= 3);
  for (const c of chunks) {
    assert.ok(c.text.length <= 80);
  }
});

const LS = String.fromCharCode(0x2028);
const opts0 = { maxChunkSize: 1000, chunkOverlap: 0, separators: DEFAULT_SEPARATORS };

/** 見出しに一致しない長い行の分割が、行の長さに比例する時間で済むこと（3 乗にならないこと）。 */
function assertFast(text: string): void {
  const startedAt = performance.now();
  const chunks = chunkDocument(text, DEFAULT_CHUNK_OPTIONS);
  const elapsedMs = performance.now() - startedAt;
  // 手元では数 ms。CI の揺れで落ちないよう余裕を取る（以前の実装は 3,204 文字で約 2 秒かかった）。
  assert.ok(elapsedMs < 500, `chunkDocument took ${elapsedMs.toFixed(1)} ms`);
  assert.ok(chunks.length > 0);
  for (const c of chunks) {
    assert.equal(c.headerPath, undefined);
  }
}

test('見出しに見える長い行（# と空白 50000 個と a CR b）も短い時間で分割する', () => {
  assertFast(`#${' '.repeat(50000)}a\rb`);
});

test('見出しに見える長い行（# と空白 50000 個と a U+2028 b）も短い時間で分割する', () => {
  assertFast(`#${' '.repeat(50000)}a${LS}b`);
});

test('見出し判定の上限より短い行でも、改行を含む見出しに見える行は本文として扱う', () => {
  const chunks = chunkDocument(`#${' '.repeat(400)}a${LS}b\n本文`, opts0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.headerPath, undefined);
});

test('ふつうの見出し（# a・末尾に空白のある ### 見出し）はこれまでどおり見出しとして扱う', () => {
  const chunks = chunkDocument('# a\n本文A\n### 見出し  \n本文B', opts0);
  assert.deepEqual(
    chunks.map((c) => [c.headerPath, c.text]),
    [
      ['a', '本文A'],
      ['a > 見出し', '本文B'],
    ],
  );
});

test('#### 以上・# の後に空白の無い行・# だけの行は見出しにしない', () => {
  const chunks = chunkDocument('#### 四\n#見出し\n#\n本文', opts0);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.headerPath, undefined);
  assert.equal(chunks[0]?.text, '#### 四\n#見出し\n#\n本文');
});

test('CRLF の文書も見出しで分け、チャンクに CR を残さない', () => {
  const chunks = chunkDocument('# 章1\r\n本文A\r\n\r\n続き\r\n## 節1.1\r\n本文B\r\n', opts0);
  assert.deepEqual(
    chunks.map((c) => [c.headerPath, c.text]),
    [
      ['章1', '本文A\n\n続き'],
      ['章1 > 節1.1', '本文B'],
    ],
  );
});

test('CR だけで改行した文書も見出しで分ける', () => {
  const chunks = chunkDocument('# 章1\r本文A\r## 節1.1\r本文B', opts0);
  assert.deepEqual(
    chunks.map((c) => [c.headerPath, c.text]),
    [
      ['章1', '本文A'],
      ['章1 > 節1.1', '本文B'],
    ],
  );
});

test('U+2028 は改行にしない（Markdown の行末ではない）', () => {
  const chunks = chunkDocument(`# 章1${LS}本文A\n## 節1.1\n本文B`, opts0);
  assert.deepEqual(
    chunks.map((c) => c.headerPath),
    [undefined, '節1.1'],
  );
});

test('500 文字までの行は見出しにし、それより長い行は本文として扱う', () => {
  const ok = `# ${'a'.repeat(498)}`;
  const long = `# ${'a'.repeat(499)}`;
  assert.equal(ok.length, 500);
  assert.equal(chunkDocument(`${ok}\n本文`, opts0)[0]?.headerPath, 'a'.repeat(498));
  const chunks = chunkDocument(`${long}\n本文`, opts0);
  assert.equal(chunks[0]?.headerPath, undefined);
  assert.equal(chunks[0]?.text, `${long}\n本文`);
});
