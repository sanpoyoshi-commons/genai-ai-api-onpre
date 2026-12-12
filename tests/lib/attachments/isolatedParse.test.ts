import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractTextFromBytes, type TextExtractLimits } from '../../../src/lib/attachments/extractText.js';
import { childExecArgv, createLimiter, MAX_CONCURRENT_PARSES } from '../../../src/lib/attachments/isolatedParse.js';
import { readZipParts } from '../../../src/lib/attachments/zipGuard.js';
import { buildPaddedPdf } from './pdfBuilder.js';
import { buildZip } from './zipBuilder.js';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../fixtures/attachments/${name}`, import.meta.url))));

const MIB = 1024 * 1024;
const LIMITS: TextExtractLimits = { maxPages: 20, maxChars: 5000, parseTimeoutMs: 20_000 };

/**
 * `run` の間、このプロセスのメインスレッドの止まり方（タイマーの遅れの最大）と RSS の増え方の最大を測る。
 * 解析が子プロセスで動いていれば、どちらも小さいまま。
 */
async function observe<T>(run: () => Promise<T>): Promise<{ value: T; maxGapMs: number; rssGrowthMib: number }> {
  const baseRss = process.memoryUsage().rss;
  let peakRss = baseRss;
  let last = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last - 10);
    last = now;
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 10);
  try {
    const value = await run();
    return { value, maxGapMs, rssGrowthMib: (peakRss - baseRss) / MIB };
  } finally {
    clearInterval(timer);
  }
}

/** 段落を細かく刻んだ docx（解析器のメモリが XML の大きさの数百倍になる形）。 */
function finelySplitDocx(xmlBytes: number): Uint8Array {
  const base = readZipParts(fixture('doc.docx'), () => true);
  const head =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>';
  const paragraph = '<w:p><w:r><w:t>a</w:t></w:r></w:p>';
  const xml = `${head}${paragraph.repeat(Math.floor(xmlBytes / paragraph.length))}</w:body></w:document>`;
  return buildZip(
    base.map((part) => ({
      name: part.name,
      content: part.name === 'word/document.xml' ? Buffer.from(xml) : part.data,
      deflate: true,
    })),
  );
}

test('createLimiter: 上限まではすぐ通し、超えた分は空くまで待たせる', async () => {
  const limiter = createLimiter(2);
  assert.equal(await limiter.acquire(1000), true);
  assert.equal(await limiter.acquire(1000), true);
  let third = false;
  const waiting = limiter.acquire(1000).then((ok) => {
    third = ok;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(third, false, '3 件目は待つ');
  assert.equal(limiter.waiting(), 1);
  limiter.release();
  await waiting;
  assert.equal(third, true, '1 件空いたら通る');
  assert.equal(limiter.active(), 2);
});

test('createLimiter: 期限までに空かなければ false（待ちの列からも外れる）', async () => {
  const limiter = createLimiter(1);
  assert.equal(await limiter.acquire(1000), true);
  assert.equal(await limiter.acquire(20), false);
  assert.equal(limiter.waiting(), 0);
  limiter.release();
  assert.equal(limiter.active(), 0);
});

test('childExecArgv: TypeScript の読み込みは引き継ぎ、デバッガとテストの指定は引き継がない', () => {
  const argv = childExecArgv(
    ['--import', 'tsx', '--inspect=9229', '--test-reporter=spec', '--require=./x.cjs', '--max-old-space-size=4096'],
    256,
  );
  assert.deepEqual(argv, ['--import', 'tsx', '--require=./x.cjs', '--max-old-space-size=256']);
  assert.deepEqual(childExecArgv([], 1024), ['--max-old-space-size=1024']);
});

test('同時実行数の上限は 2', () => {
  assert.equal(MAX_CONCURRENT_PARSES, 2);
});

test('子プロセスで解析しても、各形式の本文は今までどおり取り出せる（同時に投げても全部終わる）', async () => {
  const cases = [
    ['en-simple.pdf', 'pdf', 'Hello attachment'],
    ['doc.docx', 'docx', ''],
    ['sheet.xlsx', 'xlsx', 'りんご'],
    ['page.html', 'html', ''],
  ] as const;
  const results = await Promise.all(cases.map(([name, kind]) => extractTextFromBytes(fixture(name), kind, LIMITS)));
  results.forEach((result, i) => {
    const [name, , expected] = cases[i] ?? [];
    assert.equal(result.status, undefined, `${name}: ${result.note}`);
    assert.ok(result.text.includes(expected ?? ''), `${name}: ${result.text}`);
  });
});

test('PDF：展開後だけが大きい PDF は期限で打ち切り、親のメインスレッドもメモリも食わない', async () => {
  // 展開後 64MiB（展開前は約 65KB）。上限（256MiB）の内側なので、事前の検査は通って解析まで進む。
  const pdf = await buildPaddedPdf(64 * MIB);
  const timeoutMs = 300;
  const started = performance.now();
  const { value, maxGapMs, rssGrowthMib } = await observe(() =>
    extractTextFromBytes(pdf, 'pdf', { ...LIMITS, parseTimeoutMs: timeoutMs }),
  );
  const elapsed = performance.now() - started;
  assert.equal(value.status, 'timeout', `${value.status}: ${value.note}`);
  assert.ok(elapsed < timeoutMs + 700, `期限を大きく過ぎてから戻った: ${Math.round(elapsed)}ms`);
  assert.ok(maxGapMs < 200, `メインスレッドが ${Math.round(maxGapMs)}ms 止まった`);
  assert.ok(rssGrowthMib < 64, `親の RSS が ${Math.round(rssGrowthMib)}MiB 増えた`);
});

test('PDF：期限 100ms なら、ほぼ 100ms で timeout が返る', async () => {
  const pdf = await buildPaddedPdf(64 * MIB);
  const started = performance.now();
  const result = await extractTextFromBytes(pdf, 'pdf', { ...LIMITS, parseTimeoutMs: 100 });
  const elapsed = performance.now() - started;
  assert.equal(result.status, 'timeout');
  assert.ok(elapsed < 600, `${Math.round(elapsed)}ms かかった`);
});

test('PDF：展開の上限を超えるものは too_large', async () => {
  const pdf = await buildPaddedPdf(1024, { doubleFlate: true });
  const result = await extractTextFromBytes(pdf, 'pdf', LIMITS);
  assert.equal(result.status, 'too_large');
  assert.equal(result.text, '');
});

test('docx：解析器のメモリが上限を超えたら too_large（落ちるのは子プロセスだけ）', async () => {
  // XML 1MiB で解析器は 250MiB 前後を使う。上限を 96MiB に絞って、小さな入力でメモリの上限を起こす。
  const docx = finelySplitDocx(1 * MIB);
  assert.ok(docx.byteLength < 16 * 1024, `docx は小さい: ${docx.byteLength}`);
  const { value, maxGapMs, rssGrowthMib } = await observe(() =>
    extractTextFromBytes(docx, 'docx', { ...LIMITS, maxHeapMb: 96 }),
  );
  assert.equal(value.status, 'too_large', `${value.status}: ${value.note}`);
  assert.ok(maxGapMs < 200, `メインスレッドが ${Math.round(maxGapMs)}ms 止まった`);
  assert.ok(rssGrowthMib < 64, `親の RSS が ${Math.round(rssGrowthMib)}MiB 増えた`);

  // 子プロセスが落ちた後も、次の解析は普通に動く。
  const after = await extractTextFromBytes(fixture('doc.docx'), 'docx', LIMITS);
  assert.equal(after.status, undefined);
});

test('HTML：2 乗の時間がかかっていた形の 1MiB の入力も、期限の中で本文を返す', async () => {
  const html = `<p>␟pre${'␟'.repeat(MIB / 3)}</p><pre>a${' '.repeat(MIB)}b</pre>`;
  const { value, maxGapMs } = await observe(() =>
    extractTextFromBytes(new TextEncoder().encode(html), 'html', { ...LIMITS, parseTimeoutMs: 5000 }),
  );
  assert.equal(value.status, undefined, `${value.status}: ${value.note}`);
  assert.ok(value.text.endsWith('b'), `<pre> の中身が欠けた: ${value.text.slice(-20)}`);
  assert.ok(maxGapMs < 200, `メインスレッドが ${Math.round(maxGapMs)}ms 止まった`);
});

test('時計を進めると、子プロセスを起こさずに timeout（期限の判定は親の時計で行う）', async () => {
  let calls = 0;
  const result = await extractTextFromBytes(fixture('page.html'), 'html', LIMITS, {
    now: () => (calls++ === 0 ? 0 : 1_000_000),
  });
  assert.equal(result.status, 'timeout');
});
