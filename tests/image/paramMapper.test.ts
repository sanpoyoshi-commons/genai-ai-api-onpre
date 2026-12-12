import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isImageError } from '../../src/image/errors.js';
import { mapToImageGenRequest } from '../../src/image/paramMapper.js';

const txt = (text: string, weight = 1) => ({ text, weight });

/** PNG の先頭（magic ＋ IHDR）だけを組み、base64 にする。 */
function pngB64(width: number, height: number): string {
  const bytes = Buffer.alloc(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  bytes.writeUInt32BE(13, 8); // チャンク長
  bytes.write('IHDR', 12, 'latin1');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes.toString('base64');
}

/** JPEG の SOI → SOF0 → EOI だけを組み、base64 にする。 */
function jpegB64(width: number, height: number): string {
  const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03];
  return Buffer.from([0xff, 0xd8, ...sof0, ...new Array(9).fill(0), 0xff, 0xd9]).toString('base64');
}

/** RIFF/WEBP の先頭だけのダミー（stb_image が読まない形式でも、PNG/JPEG 以外は送らない）。 */
const WEBP_B64 = Buffer.from('RIFF\x20\0\0\0WEBPVP8 ', 'latin1').toString('base64');

const INIT = pngB64(512, 512);
const MASK = pngB64(512, 512);
const COND = jpegB64(512, 512);

test('txt2img: 単一プロンプトを正規化する', () => {
  const r = mapToImageGenRequest('sd15', {
    textPrompt: [txt('a cat')],
    cfgScale: 7,
    seed: 42,
    step: 20,
    width: 512,
    height: 768,
  });
  assert.equal(r.mode, 'txt2img');
  assert.equal(r.model, 'sd15');
  assert.equal(r.prompt, 'a cat');
  assert.equal(r.negativePrompt, undefined);
  assert.equal(r.cfgScale, 7);
  assert.equal(r.seed, 42);
  assert.equal(r.steps, 20);
  assert.equal(r.width, 512);
  assert.equal(r.height, 768);
  assert.equal(r.initImage, undefined);
});

test('プロンプト重み: 負重みは negative、非1は注意記法', () => {
  const r = mapToImageGenRequest('sd15', {
    textPrompt: [txt('a cat', 1), txt('detailed', 1.3), txt('blurry', -1), txt('ugly', -0.5)],
  });
  assert.equal(r.prompt, 'a cat, (detailed:1.3)');
  assert.equal(r.negativePrompt, 'blurry, (ugly:0.5)');
});

test('img2img: initImage のみで img2img', () => {
  const r = mapToImageGenRequest('sd15', {
    textPrompt: [txt('a cat')],
    initImage: INIT,
    imageStrength: 0.6,
  });
  assert.equal(r.mode, 'img2img');
  assert.equal(r.initImage, INIT);
  assert.equal(r.strength, 0.6);
});

test('inpaint: initImage + maskImage で inpaint', () => {
  const r = mapToImageGenRequest('sd15', {
    textPrompt: [txt('a cat')],
    initImage: INIT,
    maskImage: MASK,
  });
  assert.equal(r.mode, 'inpaint');
  assert.equal(r.initImage, INIT);
  assert.equal(r.maskImage, MASK);
});

test('controlnet: controlMode + initImage で controlnet（controlImage=initImage）', () => {
  const r = mapToImageGenRequest('sd15', {
    textPrompt: [txt('a cat')],
    initImage: COND,
    controlMode: 'CANNY_EDGE',
    controlStrength: 0.8,
  });
  assert.equal(r.mode, 'controlnet');
  assert.equal(r.controlImage, COND);
  assert.equal(r.controlStrength, 0.8);
});

test('inpaint で initImage 欠落は INVALID_REQUEST', () => {
  assert.throws(
    () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], maskImage: MASK }),
    (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
  );
});

for (const taskType of ['OUTPAINTING', 'COLOR_GUIDED_GENERATION', 'BACKGROUND_REMOVAL'] as const) {
  test(`未対応 taskType '${taskType}' は MODE_NOT_SUPPORTED`, () => {
    assert.throws(
      () => mapToImageGenRequest('sd15', { taskType, textPrompt: [txt('a cat')] }),
      (e) => isImageError(e) && e.code === 'MODE_NOT_SUPPORTED',
    );
  });
}

test('maskPrompt 指定は MODE_NOT_SUPPORTED', () => {
  assert.throws(
    () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], maskPrompt: 'the dog' }),
    (e) => isImageError(e) && e.code === 'MODE_NOT_SUPPORTED',
  );
});

test('colors 指定（color-guided）は MODE_NOT_SUPPORTED', () => {
  assert.throws(
    () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], colors: ['#ff0000'] }),
    (e) => isImageError(e) && e.code === 'MODE_NOT_SUPPORTED',
  );
});

test('textPrompt 空は INVALID_REQUEST', () => {
  assert.throws(
    () => mapToImageGenRequest('sd15', { textPrompt: [] }),
    (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
  );
});

test('正のプロンプトが無い（全て負重み）は INVALID_REQUEST', () => {
  assert.throws(
    () => mapToImageGenRequest('sd15', { textPrompt: [txt('blurry', -1)] }),
    (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
  );
});

for (const field of ['initImage', 'maskImage'] as const) {
  // maskImage は initImage と組で送る（inpaint）。initImage は正しい PNG にしておく。
  const withImage = (value: string) =>
    field === 'initImage' ? { initImage: value } : { initImage: INIT, maskImage: value };

  test(`${field}: RIFF/WEBP は INVALID_REQUEST`, () => {
    assert.throws(
      () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], ...withImage(WEBP_B64) }),
      (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
    );
  });

  test(`${field}: IHDR に 60000x60000 と書いた PNG は INVALID_REQUEST`, () => {
    assert.throws(
      () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], ...withImage(pngB64(60000, 60000)) }),
      (e) => isImageError(e) && e.code === 'INVALID_REQUEST' && e.message.includes(field),
    );
  });

  test(`${field}: base64 として画像にならない文字列は INVALID_REQUEST`, () => {
    assert.throws(
      () => mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], ...withImage('not-an-image') }),
      (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
    );
  });

  test(`${field}: 正しい JPEG は通る`, () => {
    const image = jpegB64(640, 480);
    const r = mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], ...withImage(image) });
    assert.equal(r[field], image);
  });
}

test('controlnet: 条件画像（initImage）も同じ検査を通る', () => {
  assert.throws(
    () =>
      mapToImageGenRequest('sd15', {
        textPrompt: [txt('a cat')],
        initImage: pngB64(60000, 60000),
        controlMode: 'CANNY_EDGE',
      }),
    (e) => isImageError(e) && e.code === 'INVALID_REQUEST',
  );
});

test('検査したバイトをそのまま送る（base64 の不正な文字は落として符号化し直す）', () => {
  const r = mapToImageGenRequest('sd15', { textPrompt: [txt('a cat')], initImage: `${INIT.slice(0, 8)}!!${INIT.slice(8)}` });
  assert.equal(r.initImage, INIT);
});
