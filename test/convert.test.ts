// Webtoon con tramos WebP y GIF: se analizan con una copia PNG temporal hecha por un programa del
// sistema (sips en macOS, PowerShell en Windows, dwebp/ImageMagick/ffmpeg en cualquiera) y el CBZ
// guarda la imagen original. Un tramo que no se puede decodificar no para la detección.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCbz, validatePackage } from 'koma-validate';
import { importWebtoon, type InputFile, type Pixels } from '../src/index.ts';
import { convertToPng, importWebtoonPath, writeCbzFile } from '../src/node.ts';
import { encodeGifBW, encodeWebpBW } from './encoders.ts';

const W = 400, H = 1200;

/** Tramo blanco con una viñeta negra en x 40–360, y 200–1000. */
function slice(): Pixels {
  const data = new Uint8Array(W * H * 4).fill(255);
  for (let y = 200; y < 1000; y++) for (let x = 40; x < 360; x++) data.fill(0, (y * W + x) * 4, (y * W + x) * 4 + 3);
  return { width: W, height: H, data };
}

function pngHeader(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

const near = (a: number, b: number) => Math.abs(a - b) <= 0.01;

test('un tramo que no se puede decodificar no para la detección del resto', async () => {
  const input: InputFile[] = ['001.png', '002.png', '003.png'].map((name) => ({ name, read: async () => pngHeader(W, H) }));
  const px = slice();
  const r = await importWebtoon(input, { decode: (_b, name) => (name === '002.png' ? undefined : px) });
  assert.deepEqual(r.manifest.pages.map((p) => p.panels?.length ?? 0), [1, 1, 1]);
  // El tramo ilegible cuenta como contenido sin huecos: una viñeta de borde a borde.
  assert.deepEqual(r.manifest.pages[1].panels?.[0].shape, { type: 'rect', x: 0, y: 0, w: 1, h: 1 });
  const s = r.manifest.pages[2].panels![0].shape;
  assert.ok(s.type === 'rect' && near(s.x, 0.1) && near(s.y, 200 / H) && near(s.w, 0.8) && near(s.h, 800 / H), JSON.stringify(s));
  assert.match(r.warnings.join(' '), /1 tramo\(s\) no se han podido decodificar \(«002\.png»\)/);
});

test('tramos WebP y GIF: análisis con PNG temporal y originales en el CBZ', async (t) => {
  const px = slice();
  const encoders = { webp: encodeWebpBW, gif: encodeGifBW };
  const available: string[] = [];
  for (const ext of ['webp', 'gif'] as const) if (await convertToPng(encoders[ext]({ width: 8, height: 8, data: new Uint8Array(256).fill(255) }), ext)) available.push(ext);
  if (!available.length) { t.skip('no hay ningún programa para convertir WebP ni GIF en este sistema'); return; }
  if (available.length < 2) t.diagnostic(`solo se prueba ${available.join(', ')}: falta un programa para el otro formato`);

  const dir = mkdtempSync(join(tmpdir(), 'koma-convert-'));
  const names = ['001', '002', '003'].map((n, i) => `${n}.${available[i % available.length]}`);
  const originals = new Map<string, Uint8Array>();
  for (const name of names) {
    const bytes = encoders[name.split('.')[1] as 'webp' | 'gif'](px);
    originals.set(name, bytes);
    writeFileSync(join(dir, name), bytes);
  }
  const imp = await importWebtoonPath(dir);
  const out = join(dir, 'tira.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();

  assert.doesNotMatch(imp.warnings.join(' '), /no se han podido decodificar/, imp.warnings.join(' | '));
  assert.deepEqual(imp.manifest.pages.map((p) => p.image), names);
  for (const p of imp.manifest.pages) {
    assert.equal(p.panels?.length, 1, p.image);
    const s = p.panels![0].shape;
    assert.ok(s.type === 'rect' && near(s.x, 0.1) && near(s.y, 200 / H) && near(s.w, 0.8) && near(s.h, 800 / H), `${p.image}: ${JSON.stringify(s)}`);
  }
  // El CBZ guarda las imágenes originales, byte a byte.
  for (const f of imp.files) assert.deepEqual(await f.read(), originals.get(f.name), f.name);
  const zip = openCbz(out);
  assert.deepEqual(validatePackage(zip).issues, []);
  assert.ok(readFileSync(out).length > 0);
});
