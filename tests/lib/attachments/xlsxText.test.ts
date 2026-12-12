import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { extractTextFromBytes } from '../../../src/lib/attachments/extractText.js';
import {
  exceedsSheetBounds,
  extractXlsxText,
  SheetTooLargeError,
} from '../../../src/lib/attachments/xlsxText.js';
import { readZipParts } from '../../../src/lib/attachments/zipGuard.js';
import { buildZip } from './zipBuilder.js';

const fixture = (name: string) =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`../../fixtures/attachments/${name}`, import.meta.url))));

const OPTS = { maxChars: 5000 };

/** `dates.xlsx` の2行目（見出しの次）をタブで分けて返す。 */
async function valueRow(name: string): Promise<string[]> {
  const text = await extractXlsxText(fixture(name), OPTS);
  const lines = text.split('\n');
  const row = lines[2];
  assert.ok(row, `2行目が無い: ${text}`);
  return row.split('\t');
}

test('extractXlsxText: シートごとに見出しとタブ区切りの行を出す', async () => {
  const text = await extractXlsxText(fixture('sheet.xlsx'), OPTS);
  assert.ok(text.startsWith('[シート: 売上]'));
  assert.ok(text.includes('品名\t個数'));
  assert.ok(text.includes('りんご\t3'));
  assert.ok(text.includes('[シート: メモ]'));
});

// ── 日付・時刻（2026-09-27 の実機で見つかった不具合） ───────────────────────
// Excel は日付も時刻も「起点からの日数」という1つの数で持つ。時刻だけのセルは
// 起点の日（1899-12-30）の時刻になるので、日付の部分だけを出すと時刻が落ちる。

test('日付だけのセルは YYYY-MM-DD', async () => {
  assert.equal((await valueRow('dates.xlsx'))[0], '2026-09-27');
});

test('時刻だけのセル（21:21）は 21:21（1899-12-30 にしない）', async () => {
  // 実機で「1899-12-30」と出た件。1日の割合（0.8895833…）なので丸めも要る。
  assert.equal((await valueRow('dates.xlsx'))[1], '21:21');
});

test('日時のセルは YYYY-MM-DD HH:MM（ミリ秒の誤差を秒へ丸める）', async () => {
  // read-excel-file が返す Date は 2026-09-27T21:20:59.999Z。切り捨てると 21:20:59 になる。
  assert.equal((await valueRow('dates.xlsx'))[2], '2026-09-27 21:21');
});

test('秒が 0 でない時刻は HH:MM:SS', async () => {
  assert.equal((await valueRow('dates.xlsx'))[3], '09:05:07');
});

test('日付でない数はそのまま', async () => {
  assert.equal((await valueRow('dates.xlsx'))[4], '1234');
});

test('1904 年方式のブックでも同じに出る（起点は 1904-01-01）', async () => {
  // read-excel-file は 1904 方式を 1900 方式へ直してから Date にするので、
  // 時刻だけのセルは 1904-01-01 の時刻になる。両方の起点を見ている。
  assert.deepEqual(await valueRow('dates-1904.xlsx'), [
    '2026-09-27',
    '21:21',
    '2026-09-27 21:21',
    '09:05:07',
    '1234',
  ]);
});

test('時刻は UTC の getter で取り出す（実行環境の TZ に左右されない）', async () => {
  // 1899-12-30T21:21Z を地方時（例 JST）で読むと 1899-12-31 06:21 になる。
  // 21:21 が出ているなら UTC で読んでいる。`npm test` は TZ=Asia/Tokyo でも同じ結果になる。
  const row = await valueRow('dates.xlsx');
  assert.equal(row[1], '21:21');
  assert.ok(!row[1]?.includes('-'), '日付が混ざっていない');
});

/** `sheet.xlsx` の 1 枚目のシートの中身だけを差し替えた xlsx を組む。 */
function withSheetData(sheetData: string): Uint8Array {
  const parts = readZipParts(fixture('sheet.xlsx'), () => true);
  const sheet = parts.find((part) => part.name === 'xl/worksheets/sheet1.xml');
  assert.ok(sheet, '素材に xl/worksheets/sheet1.xml が無い');
  const xml = sheet.data.toString('utf8').replace(/<sheetData[\s\S]*?(?:<\/sheetData>|\/>)/, sheetData);
  assert.notEqual(xml, sheet.data.toString('utf8'), 'sheetData を差し替えられなかった');
  return buildZip(
    parts.map((part) => ({
      name: part.name,
      content: part === sheet ? Buffer.from(xml) : part.data,
      deflate: true,
    })),
  );
}

const cell = (ref: string, value: number) => `<c r="${ref}"><v>${value}</v></c>`;

test('A1 と XFD1048576 の 2 セルだけのシートは解析せずに断る', async () => {
  const xlsx = withSheetData(
    `<sheetData><row r="1">${cell('A1', 1)}</row><row r="1048576">${cell('XFD1048576', 2)}</row></sheetData>`,
  );
  assert.equal(exceedsSheetBounds(xlsx), true);
  await assert.rejects(() => extractXlsxText(xlsx, OPTS), (err: unknown) => err instanceof SheetTooLargeError);

  const result = await extractTextFromBytes(xlsx, 'xlsx', { maxPages: 10, maxChars: 5000, parseTimeoutMs: 20_000 });
  assert.equal(result.status, 'too_large');
  assert.equal(result.text, '');
});

test('番地の書き方を変えても範囲を数える（接頭辞・実体参照・引用符の中の >・行だけの番地）', () => {
  const variants = [
    `<x:sheetData><x:row r="1"><x:c r="A1"><x:v>1</x:v></x:c><x:c x:r="XFD1000"><x:v>2</x:v></x:c></x:row></x:sheetData>`,
    `<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="&#88;FD1000"><v>2</v></c></row></sheetData>`,
    `<sheetData><row r="1"><c s=">" r="A1"><v>1</v></c><c t="n" s='>' r="XFD1000"><v>2</v></c></row></sheetData>`,
    `<sheetData><row r="1">${cell('A1', 1)}${cell('Z1', 1)}</row><row r="2000000">${cell('A2000000', 2)}</row></sheetData>`,
    `<sheetData><row r="1">${cell('AAAAA1', 1)}</row></sheetData>`,
  ];
  for (const sheetData of variants) {
    assert.equal(exceedsSheetBounds(withSheetData(sheetData)), true, sheetData);
  }
});

test('普通の表は範囲の上限に掛からない', async () => {
  assert.equal(exceedsSheetBounds(fixture('sheet.xlsx')), false);
  const rows = Array.from({ length: 100 }, (_, i) => `<row r="${i + 1}">${cell(`A${i + 1}`, i)}${cell(`CV${i + 1}`, i)}</row>`);
  const xlsx = withSheetData(`<sheetData>${rows.join('')}</sheetData>`);
  assert.equal(exceedsSheetBounds(xlsx), false);
  // 1 行が 100 列のタブ区切りなので、文字数の上限を広げて最後の行まで読む。
  const text = await extractXlsxText(xlsx, { maxChars: 50_000 });
  assert.ok(text.includes('99\t'), text.slice(-200));
});
