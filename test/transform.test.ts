// Transformación opcional de imágenes al importar: presets, tamaño máximo, reducción por áreas,
// escala de grises, cambio de formato y conservar el original cuando recomprimir no reduce.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCbz, validatePackage } from 'koma-validate';
import { decodePng, encodePng, imageInfo, resizeArea, resolveTransform, targetSize, transformImages, type ImportResult, type Pixels } from '../src/index.ts';
import { findWebpEncoder, importPath, nodeDecoder, nodeEncoder, transformPath, writeCbzFile } from '../src/node.ts';

const solid = (w: number, h: number, rgb: [number, number, number]): Pixels => {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([...rgb, 255], i * 4);
  return { width: w, height: h, data };
};

test('reducción por áreas: medias exactas, colores lisos intactos, proporciones no enteras', () => {
  // Damero 4×4 de negro y blanco → 2×2 gris medio.
  const check: Pixels = { width: 4, height: 4, data: new Uint8Array(64) };
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) { const v = (x + y) % 2 ? 255 : 0; check.data.set([v, v, v, 255], (y * 4 + x) * 4); }
  const half = resizeArea(check, 2, 2);
  assert.ok([...half.data].every((v, i) => (i % 4 === 3 ? v === 255 : v === 128 || v === 127)), [...half.data].join());
  // Un color liso sigue igual con cualquier escala.
  const red = resizeArea(solid(37, 53, [200, 30, 10]), 11, 17);
  assert.deepEqual([red.width, red.height], [11, 17]);
  for (let i = 0; i < red.data.length; i += 4) assert.deepEqual([...red.data.subarray(i, i + 4)], [200, 30, 10, 255]);
  // 3 → 2 píxeles: [0, 90, 180] → [30, 150] (cada destino cubre 1,5 de origen).
  const row: Pixels = { width: 3, height: 1, data: Uint8Array.from([0, 0, 0, 255, 90, 90, 90, 255, 180, 180, 180, 255]) };
  assert.deepEqual([...resizeArea(row, 2, 1).data].filter((_, i) => i % 4 === 0), [30, 150]);
});

test('tamaño de destino: nunca se amplía y una doble página puede medir el doble de ancho', () => {
  assert.deepEqual(targetSize(1826, 2730, { maxHeight: 2000 }), { width: 1338, height: 2000, scale: 2000 / 2730 });
  assert.deepEqual(targetSize(1000, 1500, { maxHeight: 2000 }), { width: 1000, height: 1500, scale: 1 }, 'nunca se amplía');
  assert.deepEqual(targetSize(3000, 2000, { maxWidth: 1600 }, true), { width: 3000, height: 2000, scale: 1 }, 'doble página: hasta 3200 de ancho');
  assert.equal(targetSize(4000, 2000, { maxWidth: 1600 }, true).width, 3200);
});

test('presets: según el tipo de obra, alias y ajustes a mano encima', () => {
  assert.deepEqual(resolveTransform({ preset: 'movil' }, false).transform, { format: 'jpeg', quality: 80, maxWidth: undefined, maxHeight: 2000, grayscale: undefined });
  assert.deepEqual(resolveTransform({ preset: 'movil' }, true).transform.maxWidth, 1080, 'webtoon: ancho máximo');
  assert.equal(resolveTransform({ preset: 'ereader' }, false).preset, 'movil', 'alias');
  assert.equal(resolveTransform({ preset: 'ereader-bn' }, false).transform.grayscale, true);
  assert.deepEqual(resolveTransform({ preset: 'tablet', quality: 70, maxHeight: 1800 }, false).transform, { format: 'jpeg', quality: 70, maxWidth: undefined, maxHeight: 1800, grayscale: undefined });
  assert.equal(resolveTransform({ preset: 'ligero' }, false).fallbackFormat, 'jpeg');
  assert.equal(resolveTransform({ preset: 'ligero', format: 'webp' }, false).fallbackFormat, undefined, 'formato pedido a mano: sin reserva');
  assert.throws(() => resolveTransform({ preset: 'enorme' }, false), /Preset desconocido/);
});

/** Resultado de importación sintético con imágenes PNG reales. */
function fakeImport(pages: { name: string; w: number; h: number; spread?: boolean }[], extra: string[] = [], layout: 'paged' | 'scrolled' = 'paged'): ImportResult {
  const files = pages.map((p) => { const png = encodePng(solid(p.w, p.h, [10, 120, 200])); return { name: p.name, read: async () => png }; });
  for (const e of extra) files.push({ name: e, read: async () => new TextEncoder().encode('<x/>') });
  return {
    manifest: { koma: '0.1', metadata: { readingDirection: 'ltr', layout }, pages: pages.map((p, i) => ({ id: `p${i + 1}`, image: p.name, width: p.w, height: p.h, ...(p.spread ? { spread: true } : {}) })) },
    files, warnings: [],
  };
}

test('transformación: tamaños y nombres en el manifiesto, colisiones, .acbf, reserva y estadísticas', async () => {
  const calls: string[] = [];
  const imp = fakeImport([{ name: '001.png', w: 1000, h: 3000 }, { name: '002.png', w: 3000, h: 2000, spread: true }, { name: '003.png', w: 500, h: 700 }], ['001.jpg', 'libro.acbf']);
  const r = await transformImages(imp, {
    preset: 'ligero', decode: nodeDecoder,
    encode: async (px, f, q, g) => { calls.push(`${f}${q}${g ? 'g' : ''}`); return nodeEncoder(px, f, q, g); },
    canEncode: (f) => f !== 'webp',
  });
  assert.match(r.warnings.join(' '), /No hay codificador WEBP.*se usa JPEG/);
  assert.deepEqual(r.effective, { format: 'jpeg', quality: 75, maxWidth: undefined, maxHeight: 1600, grayscale: undefined, preset: 'ligero' });
  assert.deepEqual(r.manifest.pages.map((p) => [p.image, p.width, p.height]), [
    ['001-2.jpg', 533, 1600], ['002.jpg', 2400, 1600], ['003.jpg', 500, 700],
  ], '001.jpg ya existía: 001-2.jpg');
  assert.deepEqual(imp.manifest.pages[0].image, '001.png', 'el manifiesto original no se toca');
  assert.ok(!r.files.some((f) => f.name.endsWith('.acbf')), 'el .acbf apuntaría a nombres que ya no existen');
  assert.match(r.warnings.join(' '), /\.acbf original no se incluye/);
  for (const f of r.files.filter((x) => x.name !== '001.jpg')) {
    const info = imageInfo(await f.read());
    const page = r.manifest.pages.find((p) => p.image === f.name)!;
    assert.deepEqual([info?.mediaType, info?.width, info?.height], ['image/jpeg', page.width, page.height], f.name);
  }
  assert.deepEqual(calls, ['jpeg75', 'jpeg75', 'jpeg75']);
  assert.equal(r.stats.recoded, 3);
});

test('mismo formato y tamaño: se conserva el original si recomprimir no reduce', async () => {
  const imp = fakeImport([{ name: 'a.png', w: 64, h: 96 }, { name: 'b.png', w: 64, h: 96 }]);
  let n = 0;
  const r = await transformImages(imp, {
    format: 'png', decode: nodeDecoder,
    // La primera "recomprimida" ocupa más; la segunda, menos.
    encode: (px) => { const png = encodePng(px); return n++ === 0 ? new Uint8Array([...png, ...new Uint8Array(5000)]) : png.subarray(0, 40); },
  });
  const a = await r.files[0].read(), b = await r.files[1].read();
  assert.deepEqual(a, await imp.files[0].read(), 'original conservado');
  assert.equal(b.length, 40, 'la recomprimida, más pequeña');
  assert.deepEqual([r.stats.kept, r.stats.recoded], [1, 1]);
});

test('tira vertical: la misma escala en todos los tramos y sin alto máximo', async () => {
  const imp = fakeImport([{ name: '1.png', w: 800, h: 4000 }, { name: '2.png', w: 800, h: 2500 }, { name: '3.png', w: 600, h: 1000 }], [], 'scrolled');
  const r = await transformImages(imp, { maxWidth: 400, maxHeight: 1000, decode: nodeDecoder, encode: nodeEncoder });
  assert.deepEqual(r.manifest.pages.map((p) => [p.width, p.height]), [[400, 2000], [400, 1250], [300, 500]], 'escala 0,5 para todos');
  assert.match(r.warnings.join(' '), /no se limita el alto/);
});

test('Node: codificadores JPEG (también en grises) y PNG', async () => {
  const px = solid(40, 30, [200, 30, 10]);
  for (const gray of [false, true]) {
    const jpg = await nodeEncoder(px, 'jpeg', 90, gray);
    const back = (await nodeDecoder(jpg!, 'x.jpg'))!;
    assert.deepEqual([back.width, back.height], [40, 30]);
    const [r, g, b] = back.data;
    if (gray) assert.ok(Math.abs(r - g) <= 2 && Math.abs(g - b) <= 2 && Math.abs(r - 79) <= 4, `${r},${g},${b}`);
    else assert.ok(Math.abs(r - 200) <= 6 && Math.abs(g - 30) <= 6 && Math.abs(b - 10) <= 6, `${r},${g},${b}`);
  }
  const png = decodePng((await nodeEncoder(px, 'png', 0, false))!)!;
  assert.deepEqual([...png.data.subarray(0, 4)], [200, 30, 10, 255]);
  const gray = decodePng((await nodeEncoder(px, 'png', 0, true))!)!;
  assert.deepEqual([...gray.data.subarray(0, 4)], [79, 79, 79, 255]);
});

test('Node: importar con un preset y validar el CBZ', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'koma-transform-'));
  const src = join(dir, 'tomo');
  mkdirSync(src);
  for (let i = 1; i <= 3; i++) writeFileSync(join(src, `${i}.png`), encodePng(solid(1200, 2400, [i * 60, 100, 150])));
  const imp = await transformPath(await importPath(src, { readingDirection: 'ltr' }), { preset: 'ereader-bn' });
  const out = join(dir, 'tomo.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  assert.deepEqual(imp.manifest.pages.map((p) => [p.image, p.width, p.height]), [['1.jpg', 1000, 2000], ['2.jpg', 1000, 2000], ['3.jpg', 1000, 2000]]);
  assert.equal(imp.stats.recoded, 3);
});

test('Node: WebP con un programa del sistema', async (t) => {
  if (!(await findWebpEncoder())) { t.skip('no hay cwebp, ImageMagick con WebP ni ffmpeg con libwebp'); return; }
  const webp = await nodeEncoder(solid(64, 48, [0, 128, 255]), 'webp', 80, false);
  assert.deepEqual([imageInfo(webp!)?.mediaType, imageInfo(webp!)?.width, imageInfo(webp!)?.height], ['image/webp', 64, 48]);
});
