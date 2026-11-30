// Importador Mokuro → Koma con volúmenes sintéticos (<volumen>.mokuro junto a la carpeta o el CBZ).
// Resultados validados con koma-validate.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { openKoma, volumeUnit } from '../src/index.ts';
import { importPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-mokuro-'));

function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

const TITLE_UUID = '0b7e4c2a-1111-4222-8333-944455556666';
const VOLUME_UUID = '5d3a9f10-aaaa-4bbb-8ccc-ddddeeeeffff';

// Mokuro procesó las páginas a la mitad de resolución (500×750); las imágenes del volumen son 1000×1500.
const mokuro = (prefix = '') => ({
  version: '0.2.5', title: 'Manga de prueba', title_uuid: TITLE_UUID, volume: 'Vol 03', volume_uuid: VOLUME_UUID,
  pages: [
    { version: '0.2.5', img_width: 500, img_height: 750, img_path: `${prefix}001.png`, blocks: [
      { box: [400, 50, 450, 250], vertical: true, font_size: 20, lines_coords: [], lines: ['こんにちは、', '世界！'] },
      { box: [50, 600, 150, 700], vertical: false, font_size: 18, lines_coords: [], lines: ['  '] },
      { box: [460, 700, 520, 760], vertical: true, font_size: 18, lines_coords: [], lines: ['ドン'] },
    ] },
    { version: '0.2.5', img_width: 500, img_height: 750, img_path: `${prefix}002.png`, blocks: [] },
    { version: '0.2.5', img_width: 500, img_height: 750, img_path: `${prefix}borrada.png`, blocks: [] },
  ],
});

test('carpeta de volumen con su .mokuro al lado: regiones, transcripción y metadatos', async () => {
  const dir = tmp();
  const vol = join(dir, 'Vol 03');
  mkdirSync(vol);
  for (const n of ['001', '002', '003']) writeFileSync(join(vol, `${n}.png`), png(1000, 1500));
  writeFileSync(join(dir, 'Vol 03.mokuro'), JSON.stringify(mokuro()));

  for (const path of [join(dir, 'Vol 03.mokuro'), vol]) {
    const imp = await importPath(path);
    const out = join(dir, 'vol.cbz');
    await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
    await imp.close();
    assert.deepEqual(validatePackage(openCbz(out)).issues, []);

    const m = imp.manifest;
    assert.equal(m.id, `urn:uuid:${VOLUME_UUID}`);
    assert.deepEqual(m.metadata, {
      title: { ja: 'Vol 03' }, series: { id: `urn:uuid:${TITLE_UUID}`, title: { ja: 'Manga de prueba' } },
      unit: { type: 'volume', number: '3' }, readingDirection: 'rtl', layout: 'paged',
    });
    assert.deepEqual(m.translations, [{ id: 'ja', lang: 'ja', lettering: 'image', href: 'koma/ja.json' }]);
    // Coordenadas sobre la imagen que procesó Mokuro (500×750), no sobre la del volumen.
    assert.deepEqual(m.pages[0].texts, [
      { id: 'p1-t1', kind: 'other', shape: { type: 'rect', x: 0.8, y: 0.0667, w: 0.1, h: 0.2666 } },
      { id: 'p1-t2', kind: 'other', shape: { type: 'rect', x: 0.92, y: 0.9333, w: 0.08, h: 0.0667 } },
    ]);
    assert.equal(m.pages[1].texts, undefined);

    const ja = await (await openKoma(new Uint8Array(readFileSync(out)))).translation('ja');
    assert.deepEqual(ja?.texts, { 'p1-t1': 'こんにちは、世界！', 'p1-t2': 'ドン' }, 'líneas unidas sin espacio en japonés');
    assert.deepEqual(ja?.source, { type: 'original', tool: 'mokuro 0.2.5' });

    const w = imp.warnings.join(' | ');
    for (const re of [/no corresponden/, /sin procesar/, /sin transcripción/, /recortado/, /orden de Mokuro/]) assert.match(w, re);
  }
});

test('volumen en CBZ con carpeta raíz (Mokuro la quita al descomprimir), opciones de la línea de comandos', async () => {
  const dir = tmp();
  const files: Record<string, Uint8Array> = {};
  for (const n of ['001', '002']) files[`Vol 03/${n}.png`] = png(1000, 1500);
  writeFileSync(join(dir, 'Vol 03.cbz'), zipSync(files));
  writeFileSync(join(dir, 'Vol 03.mokuro'), JSON.stringify(mokuro()));
  const imp = await importPath(join(dir, 'Vol 03.cbz'), { readingDirection: 'ltr', lang: 'en', unit: { type: 'chapter', number: '20' } });
  const out = join(dir, 'vol.koma.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  assert.equal(imp.manifest.pages[0].image, 'Vol 03/001.png');
  assert.equal(imp.manifest.pages[0].texts?.length, 2);
  assert.equal(imp.manifest.metadata?.readingDirection, 'ltr');
  assert.deepEqual(imp.manifest.metadata?.unit, { type: 'chapter', number: '20' });
  const en = await (await openKoma(new Uint8Array(readFileSync(out)))).translation('en');
  assert.equal(en?.texts['p1-t1'], 'こんにちは、 世界！', 'fuera de ja/zh, las líneas se unen con espacio');
});

test('número de tomo en el nombre del volumen', () => {
  assert.deepEqual(volumeUnit('Vol 03'), { type: 'volume', number: '3' });
  assert.deepEqual(volumeUnit('Yotsubato! v12'), { type: 'volume', number: '12' });
  assert.deepEqual(volumeUnit('Volume 1.5'), { type: 'volume', number: '1.5' });
  assert.deepEqual(volumeUnit('よつばと！ 第5巻'), { type: 'volume', number: '5' });
  assert.equal(volumeUnit('Capítulo 3'), undefined);
  assert.equal(volumeUnit('Overview'), undefined);
});

test('Mokuro respeta ComicInfo.xml y conserva el orden de las regiones', async () => {
  const dir = tmp();
  const vol = join(dir, 'Vol 1');
  mkdirSync(vol);
  writeFileSync(join(vol, '001.png'), png(1000, 1500));
  writeFileSync(join(vol, 'ComicInfo.xml'), '<?xml version="1.0"?><ComicInfo><Manga>No</Manga></ComicInfo>');
  writeFileSync(join(dir, 'Vol 1.mokuro'), JSON.stringify({
    version: '0.2.5', title: 'X', volume: 'Vol 1', pages: [{ img_width: 1000, img_height: 1500, img_path: '001.png', blocks: [
      { box: [100, 100, 200, 400], lines: ['A'] }, { box: [800, 120, 900, 380], lines: ['B'] }, { box: [400, 1000, 600, 1100], lines: ['C'] },
    ] }],
  }));
  const ltr = await importPath(join(dir, 'Vol 1.mokuro'));
  await ltr.close();
  assert.equal(ltr.manifest.metadata?.readingDirection, 'ltr', '<Manga>No</Manga> manda sobre el manga por defecto');
  assert.deepEqual((ltr.extra![0].data as { texts: Record<string, string> }).texts, { 'p1-t1': 'A', 'p1-t2': 'B', 'p1-t3': 'C' });

  writeFileSync(join(vol, 'ComicInfo.xml'), '<?xml version="1.0"?><ComicInfo><Title>Sin sentido</Title></ComicInfo>');
  const rtl = await importPath(join(dir, 'Vol 1.mokuro'));
  await rtl.close();
  assert.equal(rtl.manifest.metadata?.readingDirection, 'rtl', 'sin indicación: manga, de derecha a izquierda');
  assert.deepEqual((rtl.extra![0].data as { texts: Record<string, string> }).texts, { 'p1-t1': 'A', 'p1-t2': 'B', 'p1-t3': 'C' }, 'el orden de Mokuro');
  assert.ok(!rtl.warnings.some((w) => /se asume de izquierda a derecha/.test(w)));
});
