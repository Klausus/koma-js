// Codificador JPEG propio: lo leen jpeg-js y los decodificadores del sistema, respeta la calidad, las
// tablas y el submuestreo pedidos, y ocupa menos que jpeg-js a igual calidad.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import jpeg from 'jpeg-js';
import { encodeJpeg, jpegInfo, jpegQualityTable, type Pixels } from '../src/index.ts';

/** Imagen de prueba: degradados de color con líneas negras finas (como un cómic) y algo de ruido. */
function image(w: number, h: number, seed = 1): Pixels {
  const data = new Uint8Array(w * h * 4);
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 2 ** 32);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, line = x % 23 === 0 || y % 31 === 0;
    data[i] = line ? 0 : (x * 255) / w + rnd() * 8;
    data[i + 1] = line ? 0 : (y * 255) / h + rnd() * 8;
    data[i + 2] = line ? 0 : 128 + rnd() * 8;
    data[i + 3] = 255;
  }
  return { width: w, height: h, data };
}
const decode = (b: Uint8Array) => jpeg.decode(b, { useTArray: true, formatAsRGBA: true });
function psnr(a: Uint8Array, b: Uint8Array) {
  let e = 0, n = 0;
  for (let i = 0; i < a.length; i += 4) for (let k = 0; k < 3; k++) { const d = a[i + k] - b[i + k]; e += d * d; n++; }
  return 10 * Math.log10((255 * 255) / (e / n));
}

test('codifica con tamaños que no son múltiplo de 16 y se decodifica bien', () => {
  for (const [w, h] of [[37, 29], [1, 1], [16, 16], [130, 9]]) {
    const px = image(w, h);
    const d = decode(encodeJpeg(px));
    assert.deepEqual([d.width, d.height], [w, h]);
    // En 4:4:4, como jpeg-js (37 dB); en 4:2:0, las líneas negras de 1 px sobre color pierden más (25 dB, igual que cjpeg).
    const full = decode(encodeJpeg(px, { sampling: [1, 1] }));
    if (w * h > 100) assert.ok(psnr(px.data, full.data) > 33 && psnr(px.data, d.data) > 22, `${w}×${h}: ${psnr(px.data, full.data).toFixed(1)} / ${psnr(px.data, d.data).toFixed(1)} dB`);
  }
});

test('calidad, submuestreo, gris y tablas propias, según se piden', () => {
  const px = image(64, 48);
  const a = jpegInfo(encodeJpeg(px, { quality: 75 }))!;
  assert.equal(a.quality, 75);
  assert.deepEqual(a.sampling, [2, 2]);
  assert.equal(a.components, 3);
  assert.deepEqual(a.luma, jpegQualityTable(75));
  assert.deepEqual(a.chroma, jpegQualityTable(75, true));
  assert.deepEqual(jpegInfo(encodeJpeg(px, { quality: 90, sampling: [1, 1] }))!.sampling, [1, 1]);
  assert.deepEqual(jpegInfo(encodeJpeg(px, { sampling: [2, 1] }))!.sampling, [2, 1]);
  const g = encodeJpeg(px, { gray: true });
  assert.equal(jpegInfo(g)!.components, 1);
  const dg = decode(g);
  assert.equal(dg.data[0], dg.data[1]);
  // Con las tablas de otro JPEG, salen esas mismas.
  const luma = jpegQualityTable(83).map((v, i) => v + (i % 3)), chroma = jpegQualityTable(60, true);
  const c = jpegInfo(encodeJpeg(px, { luma, chroma }))!;
  assert.deepEqual(c.luma, luma);
  assert.deepEqual(c.chroma, chroma);
  assert.ok(Math.abs(c.quality! - 83) <= 2);
});

test('la transparencia se compone sobre blanco', () => {
  const px = { width: 16, height: 16, data: new Uint8Array(16 * 16 * 4) };
  const d = decode(encodeJpeg(px, { quality: 95 }));
  assert.ok(d.data.every((v) => v >= 250), 'blanco');
});

test('ruido puro (muchos símbolos y códigos largos) y menos bytes que jpeg-js a igual calidad', () => {
  const noise = { width: 96, height: 96, data: new Uint8Array(96 * 96 * 4).map((_, i) => (i % 4 === 3 ? 255 : (i * 2654435761) >>> 24)) };
  const dn = decode(encodeJpeg(noise, { quality: 100, sampling: [1, 1] }));
  assert.ok(psnr(noise.data, dn.data) > 30);
  // Sin submuestreo, la misma imagen que jpeg-js (mismas tablas y DCT) en menos bytes: Huffman optimizado.
  const px = image(400, 300);
  const theirs = jpeg.encode({ data: px.data, width: 400, height: 300 }, 90).data;
  const full = encodeJpeg(px, { quality: 90, sampling: [1, 1] }), half = encodeJpeg(px, { quality: 90 });
  assert.ok(full.length < theirs.length * 0.97, `${full.length} frente a ${theirs.length}`);
  assert.ok(Math.abs(psnr(px.data, decode(full).data) - psnr(px.data, decode(theirs).data)) < 0.3);
  assert.ok(half.length < full.length * 0.8, `${half.length} frente a ${full.length}`);
});
