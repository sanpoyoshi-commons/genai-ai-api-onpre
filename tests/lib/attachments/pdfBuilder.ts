import { createDeflate, deflateSync } from 'node:zlib';

/**
 * テスト用の 1 ページの PDF を組む。本文のストリームは FlateDecode で、展開すると
 * 「短い文字の描画＋`padBytes` バイトの空白」になる（展開後だけが大きい PDF の見立て）。
 *
 * 展開前の大きなバイト列をテストのプロセスに持たないよう、空白は流しながら圧縮する。
 */
export async function buildPaddedPdf(padBytes: number, options: { filter?: string; doubleFlate?: boolean } = {}) {
  const chunk = Buffer.alloc(1024 * 1024, 0x20);
  const deflate = createDeflate({ level: 9 });
  const parts: Buffer[] = [];
  deflate.on('data', (data: Buffer) => parts.push(data));
  const done = new Promise<void>((resolve, reject) => {
    deflate.on('end', resolve);
    deflate.on('error', reject);
  });
  deflate.write(Buffer.from('BT /F1 12 Tf 10 10 Td (hi) Tj ET\n'));
  for (let left = padBytes; left > 0; left -= chunk.length) {
    const piece = left >= chunk.length ? chunk : chunk.subarray(0, left);
    if (!deflate.write(piece)) {
      await new Promise((resolve) => deflate.once('drain', resolve));
    }
  }
  deflate.end();
  await done;

  let stream = Buffer.concat(parts);
  let filter = options.filter ?? '/FlateDecode';
  if (options.doubleFlate) {
    stream = deflateSync(stream);
    filter = '[/FlateDecode /FlateDecode]';
  }
  return buildPdf(stream, filter);
}

/** 本文のストリーム（フィルタを掛けた後のバイト列）から PDF を組む。 */
export function buildPdf(stream: Buffer, filter: string): Uint8Array {
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${stream.length} /Filter ${filter} >>\nstream\n`),
      stream,
      Buffer.from('\nendstream'),
    ]),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ];
  const out: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = out[0]?.length ?? 0;
  objects.forEach((body, i) => {
    offsets.push(length);
    const obj = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
    out.push(obj);
    length += obj.length;
  });
  const xref =
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('') +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
  out.push(Buffer.from(xref));
  return new Uint8Array(Buffer.concat(out));
}
