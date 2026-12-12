import readXlsxFile from 'read-excel-file/node';
import { readZipParts } from './zipGuard.js';

/**
 * xlsx から表の文字を取り出す（read-excel-file 9.3.10・MIT）。
 *
 * シートごとに `[シート: 名前]` の見出しを置き、各行をタブ区切りで並べる。
 * **数式ではなく値を取る**（read-excel-file はシートに保存された計算済みの値を読み、式を評価しない）。
 *
 * Node の入口（`read-excel-file/node`）は `worker-f/node` を import するが、
 * 実際にワーカーは起こさない（`parseSpreadsheetContentsInWorker` は受け取った関数を使わず、
 * 同じスレッドで解析する。JSDoc にも "Not used" とある）。`node:worker_threads` が読み込まれるだけ。
 *
 * 上限の切りは呼び出し側（`ATTACHMENT_MAX_CHARS`）と同じだが、巨大なシートで文字列を作り切らないよう
 * ここでも累積で打ち切る。
 */

export interface XlsxExtractOptions {
  /** これを超えたら組み立てを止める（呼び出し側がさらに正確に切る）。 */
  maxChars: number;
}

/**
 * Excel の日付の起点（通し番号 0 の日）。read-excel-file は 1904 方式のブックも
 * 1900 方式へ直してから `Date` にするので、時刻だけのセルはこのどちらかの日付になる。
 */
const EXCEL_EPOCH_1900 = Date.UTC(1899, 11, 30);
const EXCEL_EPOCH_1904 = Date.UTC(1904, 0, 1);

const pad = (n: number) => String(n).padStart(2, '0');

/**
 * 日付・時刻のセルを文字へ。
 *
 * Excel は日付も時刻も「起点からの日数」という1つの数で持ち、時刻だけのセル（例 21:21）は
 * 起点の日の時刻になる。**日付の部分だけを出すと時刻が落ちて「1899-12-30」になる**ため、
 * 中身に応じて出し分ける：
 *  - 時刻が 0 → `YYYY-MM-DD`
 *  - 日付が起点（1899-12-30 か 1904-01-01）→ `HH:MM`（秒があれば `HH:MM:SS`）
 *  - それ以外 → `YYYY-MM-DD HH:MM`（秒があれば `:SS`）
 *
 * 時刻は1日の割合（21:21＝0.8895833…）なので、`Date` に直すと 21:20:59.999 のような誤差が出る。
 * **秒の単位へ丸めてから**書き出す。取り出しは UTC の getter で行う（コンテナの TZ に左右されない）。
 */
function formatDateCell(value: Date): string {
  const rounded = new Date(Math.round(value.getTime() / 1000) * 1000);
  const year = rounded.getUTCFullYear();
  const month = rounded.getUTCMonth();
  const day = rounded.getUTCDate();
  const hours = rounded.getUTCHours();
  const minutes = rounded.getUTCMinutes();
  const seconds = rounded.getUTCSeconds();

  const datePart = `${year}-${pad(month + 1)}-${pad(day)}`;
  if (hours === 0 && minutes === 0 && seconds === 0) {
    return datePart;
  }

  const timePart = seconds === 0 ? `${pad(hours)}:${pad(minutes)}` : `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`;
  const dayStart = Date.UTC(year, month, day);
  if (dayStart === EXCEL_EPOCH_1900 || dayStart === EXCEL_EPOCH_1904) {
    // 時刻だけのセル。日付は Excel の起点でしかないので出さない。
    return timePart;
  }
  return `${datePart} ${timePart}`;
}

/** セルの値を文字へ。 */
function cellToText(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (value instanceof Date) {
    return formatDateCell(value);
  }
  return String(value);
}

/** シートの範囲の上限（Excel の行数・列数の上限と、行×列の合計）。 */
export const MAX_SHEET_ROWS = 1048576;
export const MAX_SHEET_COLUMNS = 16384;
/**
 * 全シートの「最大の行番号 × 最大の列番号」の合計の上限。
 *
 * read-excel-file は `<row r>`・`<c r>` の番地の最大値まで空のセルを埋めた密な表を作る
 * （`<dimension>` は見ない）。番地を遠くに置くと、数 KB の xlsx でも行×列に比例したメモリと時間を使う
 * （実測：行×列 400 万で +93MiB）。200 万なら数十 MiB に収まり、普通の表（例 5 万行 × 40 列）は通る。
 */
export const MAX_SHEET_CELLS = 2_000_000;

export class SheetTooLargeError extends Error {
  constructor() {
    super('sheet range too large');
    this.name = 'SheetTooLargeError';
  }
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** 属性値の実体参照を戻す（解析器 saxen が属性値に対して行うのと同じ範囲）。 */
function decodeXmlEntities(value: string): string {
  if (!value.includes('&')) {
    return value;
  }
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, ref: string) => {
    if (ref[0] === '#') {
      const code = ref[1] === 'x' || ref[1] === 'X' ? Number.parseInt(ref.slice(2), 16) : Number.parseInt(ref.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return XML_ENTITIES[ref] ?? whole;
  });
}

/**
 * セルの番地を行と列へ（read-excel-file の parseCellAddress と同じ規則：数字が出るまでの文字を
 * 26 進の列として数える）。番地にならなければ undefined。
 */
function parseCellAddress(address: string): { row: number; column: number } | undefined {
  let column = 0;
  for (let i = 0; i < address.length; i++) {
    const code = address.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      const row = Number(address.slice(i));
      return Number.isNaN(row) ? undefined : { row, column };
    }
    column = column * 26 + (code - 64);
    if (column > MAX_SHEET_COLUMNS) {
      // これ以上は数えなくても上限超え（巨大な数を作らない）。
      return { row: 0, column };
    }
  }
  return undefined;
}

/** 開始タグの名前（接頭辞を外したもの）と、属性を読み始める位置。 */
const OPEN_TAG = /<(?:[A-Za-z_][\w.-]*:)?(row|c)(?=[\s/>])/g;
/** 属性 1 つ（接頭辞つきの名前も拾う）。引用符の中の `>` で止まらないよう値は引用符で区切る。 */
const ATTRIBUTE = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("[^"]*"|'[^']*')/y;

/** 1 つの XML の中の、行番号と列番号の最大値。 */
function sheetExtent(xml: string): { rows: number; columns: number } {
  let rows = 0;
  let columns = 0;
  OPEN_TAG.lastIndex = 0;
  for (let open = OPEN_TAG.exec(xml); open !== null; open = OPEN_TAG.exec(xml)) {
    const isRow = open[1] === 'row';
    ATTRIBUTE.lastIndex = OPEN_TAG.lastIndex;
    let end = OPEN_TAG.lastIndex;
    for (let attr = ATTRIBUTE.exec(xml); attr !== null; attr = ATTRIBUTE.exec(xml)) {
      end = ATTRIBUTE.lastIndex;
      const name = attr[1] ?? '';
      if (name !== 'r' && !name.endsWith(':r')) {
        continue;
      }
      const value = decodeXmlEntities((attr[2] ?? '').slice(1, -1));
      if (isRow) {
        const row = Number(value);
        if (Number.isFinite(row)) {
          rows = Math.max(rows, row);
        }
      } else {
        const cell = parseCellAddress(value);
        if (cell) {
          rows = Math.max(rows, cell.row);
          columns = Math.max(columns, cell.column);
        }
      }
    }
    // 次のタグは属性の終わりから探す（属性値の中の `<` は XML では書けない）。
    // 粘着の正規表現は当たらなかったときに lastIndex を 0 へ戻すので、最後に当たった位置を使う。
    OPEN_TAG.lastIndex = end;
  }
  return { rows, columns };
}

/**
 * 解析の前に、シートの番地の範囲が上限を超えないかを見る（超えたら true）。
 *
 * シートの置き場所は workbook の rels で決まり `xl/worksheets/` とは限らないので、xlsx の中の XML を
 * すべて走査する（シートでない XML に `<c r>` があっても、多めに数えるだけで安全側）。
 */
export function exceedsSheetBounds(bytes: Uint8Array): boolean {
  let cells = 0;
  for (const part of readZipParts(bytes, (name) => /\.xml$/i.test(name))) {
    const { rows, columns } = sheetExtent(part.data.toString('latin1'));
    if (rows > MAX_SHEET_ROWS || columns > MAX_SHEET_COLUMNS) {
      return true;
    }
    cells += rows * columns;
    if (cells > MAX_SHEET_CELLS) {
      return true;
    }
  }
  return false;
}

export async function extractXlsxText(bytes: Uint8Array, options: XlsxExtractOptions): Promise<string> {
  if (exceedsSheetBounds(bytes)) {
    throw new SheetTooLargeError();
  }
  // 9.x は1回の呼び出しで全シート（名前＋行）を返す。zip の展開も1回で済む。
  const sheets = await readXlsxFile(Buffer.from(bytes));

  const parts: string[] = [];
  let chars = 0;
  for (const { sheet, data } of sheets) {
    if (chars >= options.maxChars) {
      break;
    }
    const head = `[シート: ${sheet}]`;
    parts.push(head);
    chars += head.length + 1;
    for (const row of data) {
      if (chars >= options.maxChars) {
        break;
      }
      const line = row.map(cellToText).join('\t').trimEnd();
      parts.push(line);
      chars += line.length + 1;
    }
  }

  return parts.join('\n').trim();
}
