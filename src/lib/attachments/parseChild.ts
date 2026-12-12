import { extractDocxText } from './docxText.js';
import { extractHtmlText } from './htmlText.js';
import type { ParseReply, ParseRequest } from './isolatedParse.js';
import { extractPdfText, PdfTimeoutError, PdfTooLargeError } from './pdfText.js';
import { extractXlsxText, SheetTooLargeError } from './xlsxText.js';
import { checkZip } from './zipGuard.js';

/**
 * 文書を解析する子プロセスの入口（`isolatedParse.ts` が fork する）。
 *
 * 親から依頼を 1 つ受け取り、解析して返事を 1 つ返したら終わる。zip の検査（展開して数える）も
 * ここで行う（親のメインスレッドで最大 100MiB を展開しないため）。
 */

async function handle(request: ParseRequest): Promise<ParseReply> {
  const { kind, bytes } = request;
  if (kind === 'docx' || kind === 'xlsx') {
    const verdict = checkZip(bytes);
    if (!verdict.ok) {
      return { ok: false, reason: verdict.reason === 'too_large' ? 'zip_too_large' : 'zip_unreadable' };
    }
  }
  try {
    if (kind === 'pdf') {
      const pdf = await extractPdfText(bytes, {
        maxPages: request.maxPages,
        maxChars: request.maxChars,
        timeoutMs: request.timeoutMs,
      });
      return { ok: true, text: pdf.text, pages: pdf.pages, extractedPages: pdf.extractedPages, truncated: pdf.truncated };
    }
    if (kind === 'html') {
      return { ok: true, text: extractHtmlText(bytes) };
    }
    if (kind === 'docx') {
      return { ok: true, text: await extractDocxText(bytes) };
    }
    return { ok: true, text: await extractXlsxText(bytes, { maxChars: request.maxChars }) };
  } catch (err) {
    if (err instanceof PdfTimeoutError) {
      return { ok: false, reason: 'timeout' };
    }
    if (err instanceof PdfTooLargeError) {
      return { ok: false, reason: 'pdf_too_large' };
    }
    if (err instanceof SheetTooLargeError) {
      return { ok: false, reason: 'sheet_too_large' };
    }
    return { ok: false, reason: 'error' };
  }
}

if (process.send) {
  // 親がいなくなったら、解析の途中でも終わる。
  process.on('disconnect', () => process.exit(0));
  process.once('message', (request: ParseRequest) => {
    void handle(request)
      .catch((): ParseReply => ({ ok: false, reason: 'error' }))
      .then((reply) => process.send?.(reply, () => process.exit(0)));
  });
} else {
  // 親なしで起動された（IPC が無い）。何もしない。
  process.exitCode = 1;
}
