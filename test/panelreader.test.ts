// Importador PanelReader → Koma con JSON sintéticos en las variantes que lee el plugin
// (Kaito0/panelreader.koplugin): lista de páginas, diccionario, `panels` suelto e índice de capítulos.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { importPanelReader, isPanelReaderJson } from '../src/index.ts';
import { importPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-panelreader-'));

function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

test('JSON de PanelReader junto a la carpeta: viñetas por nombre de imagen, sentido y recorte', async () => {
  const dir = tmp();
  const book = join(dir, 'Tomo 1');
  mkdirSync(book);
  for (const n of ['001', '002', '010']) writeFileSync(join(book, `${n}.png`), png(1000, 1500));
  writeFileSync(join(dir, 'Tomo 1.json'), JSON.stringify({
    reading_direction: 'rtl', total_pages: 3,
    pages: [
      // Desordenadas y con nombre: se asocian por imagen, no por número.
      { page: 3, image: '010.png', panels: [{ x: 0.5, y: 0, w: 0.5, h: 0.5 }] },
      { page: 1, image: '001.png', panels: [{ x: 0.5, y: 0, w: 0.5, h: 0.4 }, { x: 0, y: 0, w: 0.5, h: 0.4 }, { x: 0.05, y: 0.45, w: 1, h: 0.6 }] },
      { page: 2, image: '002.png', panels: [] },
    ],
  }));
  const imp = await importPath(book);
  const out = join(dir, 'tomo.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  const m = imp.manifest;
  assert.equal(m.metadata?.readingDirection, 'rtl');
  assert.deepEqual(m.pages[0].panels, [
    { id: 'p1-v1', shape: { type: 'rect', x: 0.5, y: 0, w: 0.5, h: 0.4 } },
    { id: 'p1-v2', shape: { type: 'rect', x: 0, y: 0, w: 0.5, h: 0.4 } },
    { id: 'p1-v3', shape: { type: 'rect', x: 0.05, y: 0.45, w: 0.95, h: 0.55 } },
  ], 'el orden del JSON es el orden de lectura; la tercera se recorta al borde');
  assert.equal(m.pages[1].panels, undefined);
  assert.deepEqual(m.pages[2].panels?.map((p) => p.id), ['p3-v1']);
  assert.match(imp.warnings.join(' '), /1 viñeta\(s\) que se salían/);
});

test('variantes que también lee el plugin: diccionario por número o nombre, y lista suelta', async () => {
  const files = ['a.png', 'b.png'].map((name) => ({ name, read: async () => png(800, 1200) }));
  const dict = await importPanelReader(files, { reading_direction: 'ltr', pages: { 1: [{ x: 0, y: 0, w: 1, h: 0.5 }], 'b.png': [{ x: 0, y: 0.5, w: 1, h: 0.5 }] } });
  assert.deepEqual(dict.manifest.pages.map((p) => p.panels?.length), [1, 1]);
  const loose = await importPanelReader(files, { reading_direction: 'ltr', panels: [{ x: 0.1, y: 0.1, w: 0.8, h: 0.8 }, { x: 'mal' }] });
  assert.deepEqual(loose.manifest.pages.map((p) => p.panels?.length), [1, undefined], 'solo la primera página');
  assert.match(loose.warnings.join(' '), /1 viñeta\(s\) vacías o mal formadas/);
  assert.ok(!isPanelReaderJson({ koma: '0.1', pages: [{ id: 'p1', image: 'a.png' }] }), 'un koma.json no se confunde');
  assert.ok(!isPanelReaderJson({ readingOrder: [] }));
});

test('índice de capítulos: un JSON por capítulo, páginas numeradas dentro de cada uno, y el índice de Koma', async () => {
  const dir = tmp();
  const pages: Record<string, Uint8Array> = {};
  for (let i = 1; i <= 5; i++) pages[`p${i}.png`] = png(1000, 1500);
  writeFileSync(join(dir, 'Serie.cbz'), zipSync(pages));
  writeFileSync(join(dir, 'Serie.json'), JSON.stringify({
    archive_name: 'Serie', total_chapters: 2, reading_direction: 'rtl',
    chapters: [{ name: 'Chapter 1', total_pages: 2, json_file: 'c1.json' }, { name: 'Chapter 2', total_pages: 3, json_file: 'c2.json' }],
  }));
  writeFileSync(join(dir, 'c1.json'), JSON.stringify({ reading_direction: 'rtl', total_pages: 2, pages: [{ page: 2, panels: [{ x: 0, y: 0, w: 1, h: 1 }] }] }));
  writeFileSync(join(dir, 'c2.json'), JSON.stringify({ reading_direction: 'rtl', total_pages: 3, pages: [{ page: 1, panels: [{ x: 0, y: 0, w: 1, h: 0.5 }, { x: 0, y: 0.5, w: 1, h: 0.5 }] }] }));
  const imp = await importPath(join(dir, 'Serie.json'));
  const out = join(dir, 'Serie.koma.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  const m = imp.manifest;
  assert.deepEqual(m.pages.map((p) => p.panels?.length ?? 0), [0, 1, 2, 0, 0], 'página 2 del cap. 1 y página 1 del cap. 2 (= página 3)');
  assert.deepEqual(m.contents?.map((c) => [c.id, c.start, c.end]), [['ch-1', 'p1', 'p2'], ['ch-2', 'p3', 'p5']]);
});

test('JSON en panel_result/ (donde lo dejan los scripts de PanelReader)', async () => {
  const dir = tmp();
  writeFileSync(join(dir, 'Libro.cbz'), zipSync({ '1.png': png(1000, 1500), 'koma-no.txt': strToU8('x') }));
  mkdirSync(join(dir, 'panel_result'));
  writeFileSync(join(dir, 'panel_result', 'Libro.json'), JSON.stringify({ reading_direction: 'ltr', total_pages: 1, pages: [{ page: 1, image: '1.png', panels: [{ x: 0, y: 0, w: 1, h: 1 }] }] }));
  const imp = await importPath(join(dir, 'Libro.cbz'));
  await imp.close();
  assert.deepEqual(imp.manifest.pages[0].panels?.length, 1);
  assert.equal(imp.manifest.metadata?.readingDirection, 'ltr');
});
