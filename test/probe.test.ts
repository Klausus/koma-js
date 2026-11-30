// Tamaño de las imágenes leyendo solo su principio: ZipReader.readHead (entradas guardadas y
// comprimidas) y probeImage (64 KB, luego 1 MB, luego entera).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { bytesSource, probeImage, ZipReader } from '../src/index.ts';

/** JPEG mínimo: SOI, un segmento APP1 de `meta` bytes y SOF0 con el tamaño. */
function jpeg(w: number, h: number, meta: number): Uint8Array {
  const segs: number[] = [0xff, 0xd8];
  for (let left = meta; left > 0;) {
    const len = Math.min(65533, left);
    segs.push(0xff, 0xe1, ((len + 2) >> 8) & 0xff, (len + 2) & 0xff, ...new Array(len).fill(0x41));
    left -= len;
  }
  segs.push(0xff, 0xc0, 0, 17, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1);
  segs.push(0xff, 0xd9);
  return Uint8Array.from(segs);
}

test('ZipReader.readHead: principio de entradas guardadas y comprimidas', async () => {
  const big = new Uint8Array(300_000).map((_, i) => (i * 7) % 251);
  const zip = await ZipReader.open(bytesSource(zipSync({ 'guardada.bin': [big, { level: 0 }], 'comprimida.bin': [big, { level: 9 }], 'corta.bin': [big.subarray(0, 10), { level: 6 }] })));
  for (const name of ['guardada.bin', 'comprimida.bin']) {
    assert.deepEqual(await zip.readHead(name, 1000), big.subarray(0, 1000), name);
    assert.deepEqual(await zip.readHead(name, 100_000), big.subarray(0, 100_000), name);
  }
  assert.deepEqual(await zip.readHead('corta.bin', 1000), big.subarray(0, 10), 'más corta que lo pedido');
  await assert.rejects(zip.readHead('no-existe', 10));
});

test('probeImage: lee lo mínimo y solo amplía si hace falta', async () => {
  for (const [meta, expected] of [[100, [64 * 1024]], [200_000, [64 * 1024, 1024 * 1024]], [1_500_000, [64 * 1024, 1024 * 1024, 'entera']]] as const) {
    const img = jpeg(1200, 1800, meta);
    const reads: (number | string)[] = [];
    const info = await probeImage({
      read: async () => { reads.push('entera'); return img; },
      readHead: async (n) => { reads.push(n); return img.subarray(0, n); },
    });
    assert.deepEqual(info, { width: 1200, height: 1800, mediaType: 'image/jpeg' }, `metadatos de ${meta} bytes`);
    assert.deepEqual(reads, expected, `metadatos de ${meta} bytes`);
  }
  // Sin lectura parcial, la imagen entera.
  assert.equal((await probeImage({ read: async () => jpeg(10, 20, 0) }))?.height, 20);
});
