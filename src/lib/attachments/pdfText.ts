import { createRequire } from 'node:module';
import path from 'node:path';
import { constants as zlibConstants, createInflate } from 'node:zlib';

/**
 * PDF の文字の取り出し（pdfjs-dist 6.3.289・Apache-2.0）。
 *
 * `getDocument()` と `getTextContent()` だけを使う。描画はしないので canvas は要らない
 * （pdfjs-dist の optional 依存 `@napi-rs/canvas` は `NodeCanvasFactory._createCanvas` からしか
 * require されない＝runtime イメージからは外してよい。Dockerfile の `--omit=optional` を参照）。
 *
 * **`cMapUrl` と `cMapPacked` は日本語 PDF に必須**【事実：2026-09-27 に実測】。定義済み Adobe CMap
 * （`UniJIS-UCS2-H` 等）を使うフォントでは、未指定だと pdf.js が
 * `loadFont - translateFont failed: Ensure that the cMapUrl API parameter is provided.` を warn して
 * **例外を投げずに本文が空文字になる**（=「読めません」と同じ症状に戻る）。
 * `standardFontDataUrl` は必須ではない（`fetchStandardFontData` が例外を握って warn し null を返す）が、
 * 非埋め込みの標準フォントで毎回 warn が出るので渡しておく。`wasmUrl` は JS 実装へ落ちるので渡さない。
 *
 * 時間切れは、ページごとに await を挟み、期限を超えたらそこで打ち切る。ただしこれは止められる所で
 * 止めるだけで、展開や解析の途中では止まらない。止まらない場合の打ち切りは、この処理を動かす
 * 子プロセスを外から止めて行う（`isolatedParse.ts`）。
 *
 * 解析の前に、FlateDecode のストリームを展開した大きさの合計を数え、上限を超えたら解析しない
 * （`exceedsPdfDecodeBudget`）。pdf.js は展開したバイト列を JavaScript のヒープの外に置くので、
 * 子プロセスのヒープの上限では止まらないため（実測：261KB の PDF で展開後 256MiB）。
 */

/** FlateDecode のストリームを展開した大きさの合計の上限。 */
export const MAX_PDF_DECODED_BYTES = 256 * 1024 * 1024;

export class PdfTooLargeError extends Error {
  constructor() {
    super('pdf streams expand beyond the budget');
    this.name = 'PdfTooLargeError';
  }
}

/** 展開で大きくなるフィルタ（略称を含む）。 */
const EXPANDING_FILTERS = new Set(['FlateDecode', 'Fl', 'LZWDecode', 'LZW', 'RunLengthDecode', 'RL']);
const FLATE_FILTERS = new Set(['FlateDecode', 'Fl']);

/** PDF の名前の `#xx`（16 進の書き換え）を戻す。`/Fl#61teDecode` は `/FlateDecode` と同じ名前。 */
function decodePdfName(name: string): string {
  return name.replace(/#([0-9a-fA-F]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
}

/** ストリームの辞書に書かれたフィルタの名前（順番どおり）。 */
function streamFilters(dict: string): string[] {
  const filters: string[] = [];
  for (const match of dict.matchAll(/\/Filter\s*(\[[^\]]*\]|\/[^\s/[\]<>()]+)/g)) {
    for (const name of (match[1] ?? '').matchAll(/\/([^\s/[\]<>()]+)/g)) {
      filters.push(decodePdfName(name[1] ?? ''));
    }
  }
  return filters;
}

/** zlib のデータを展開した長さを数える（出力は持たない）。`limit` を超えたらそこで止める。 */
function inflatedLength(data: Uint8Array, limit: number): Promise<number> {
  return new Promise((resolve) => {
    // 末尾が欠けたデータも pdf.js は読める所まで読むので、途中までの長さを数える。
    const inflate = createInflate({ finishFlush: zlibConstants.Z_SYNC_FLUSH });
    let total = 0;
    inflate.on('data', (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > limit) {
        inflate.destroy();
        resolve(total);
      }
    });
    inflate.on('end', () => resolve(total));
    inflate.on('error', () => resolve(total));
    inflate.on('close', () => resolve(total));
    inflate.end(data);
  });
}

/**
 * FlateDecode のストリームを展開した大きさの合計が `budget` を超えるか（超えたら true）。
 *
 * 文書の中の `stream`〜`endstream` をすべて拾う（相互参照表は信じない。pdf.js は壊れた表でも
 * 中身を探して読むため）。辞書は直前の `obj` から `stream` までとする。
 * - 展開で大きくなるフィルタを 2 つ以上重ねたもの（Flate の Flate など）は、外側だけ数えても
 *   意味が無いので、それだけで超えたことにする。
 * - 先頭のフィルタが Flate のものは、実際に展開して長さを数える。
 * - それ以外（暗号化された中身、LZW など）は数えない。そこは子プロセスのメモリの見張りと
 *   時間の上限が止める。
 */
export async function exceedsPdfDecodeBudget(data: Uint8Array, budget = MAX_PDF_DECODED_BYTES): Promise<boolean> {
  const text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('latin1');
  const keyword = /stream(?:\r\n|\n|\r)/g;
  let total = 0;
  for (let match = keyword.exec(text); match !== null; match = keyword.exec(text)) {
    if (match.index >= 3 && text.startsWith('end', match.index - 3)) {
      continue;
    }
    const start = keyword.lastIndex;
    const endstream = text.indexOf('endstream', start);
    const end = endstream < 0 ? text.length : endstream;
    const dictStart = Math.max(0, text.lastIndexOf('obj', match.index));
    const filters = streamFilters(text.slice(dictStart, match.index));
    const expanding = filters.filter((name) => EXPANDING_FILTERS.has(name)).length;
    if (expanding >= 2) {
      return true;
    }
    if (filters.length > 0 && FLATE_FILTERS.has(filters[0] ?? '')) {
      total += await inflatedLength(data.subarray(start, end), budget - total);
      if (total > budget) {
        return true;
      }
    }
    keyword.lastIndex = end;
  }
  return false;
}

export interface PdfExtractResult {
  text: string;
  /** PDF 全体のページ数。 */
  pages: number;
  /** 実際に読んだページ数。 */
  extractedPages: number;
  /** ページ数・文字数・時間のいずれかで打ち切ったか。 */
  truncated: boolean;
}

export interface PdfExtractOptions {
  maxPages: number;
  maxChars: number;
  timeoutMs: number;
  /** 時計。既定は Date.now。テストが時間切れを決定的に起こすための seam。 */
  now?: () => number;
}

/** pdfjs-dist のパッケージ根（cmaps/ と standard_fonts/ の親）。 */
function pdfjsRoot(): string {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve('pdfjs-dist/package.json'));
}

type PdfjsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfjs: Promise<PdfjsModule> | undefined;

/** 初回使用時にだけ読み込む（api の起動を 35MB の import で遅くしない）。 */
function loadPdfjs(): Promise<PdfjsModule> {
  if (!pdfjs) {
    pdfjs = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjs;
}

/** 期限つきで待つ。超えたら TimeoutError を投げる（呼び出し側が注記へ変える）。 */
async function withDeadline<T>(promise: PromiseLike<T>, deadline: number, now: () => number): Promise<T> {
  const remaining = deadline - now();
  if (remaining <= 0) {
    throw new PdfTimeoutError();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new PdfTimeoutError()), remaining);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export class PdfTimeoutError extends Error {
  constructor() {
    super('pdf parse timed out');
    this.name = 'PdfTimeoutError';
  }
}

export async function extractPdfText(data: Uint8Array, options: PdfExtractOptions): Promise<PdfExtractResult> {
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  if (await exceedsPdfDecodeBudget(data)) {
    throw new PdfTooLargeError();
  }
  const { getDocument } = await loadPdfjs();
  const root = pdfjsRoot();

  const task = getDocument({
    // pdf.js は入力の ArrayBuffer を worker へ transfer する。呼び出し側は使い回さないこと。
    data,
    // 日本語 PDF の CID→Unicode に要る。末尾のスラッシュは必須（getFactoryUrlProp が検査する）。
    cMapUrl: path.join(root, 'cmaps') + path.sep,
    cMapPacked: true,
    standardFontDataUrl: path.join(root, 'standard_fonts') + path.sep,
    // XFA（フォーム）は解釈しない。既定も false だが、将来の既定の変更に備えて明示する。
    enableXfa: false,
    // 壊れた PDF でも読める範囲を返す（既定。明示しておく）。
    stopAtErrors: false,
  });

  try {
    const doc = await withDeadline(task.promise, deadline, now);
    const pages = doc.numPages;
    const limit = Math.min(pages, options.maxPages);
    const chunks: string[] = [];
    let chars = 0;
    let extractedPages = 0;
    let truncated = pages > limit;

    for (let n = 1; n <= limit; n++) {
      if (now() >= deadline) {
        truncated = true;
        break;
      }
      const page = await withDeadline(doc.getPage(n), deadline, now);
      const content = await withDeadline(page.getTextContent(), deadline, now);
      const pageText = content.items.map((item) => ('str' in item ? item.str : '')).join('');
      page.cleanup();
      extractedPages += 1;
      chunks.push(pageText);
      chars += pageText.length;
      if (chars >= options.maxChars) {
        truncated = truncated || n < pages;
        break;
      }
    }

    return { text: chunks.join('\n'), pages, extractedPages, truncated };
  } finally {
    // worker（Node では同一プロセスの fake worker）を必ず畳む。
    await task.destroy().catch(() => undefined);
  }
}
