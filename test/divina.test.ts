// Importador Divina → Koma con publicaciones sintéticas (manifest.json + Guided Navigation).
// Resultados validados con koma-validate.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { openKoma, parseXywh } from '../src/index.ts';
import { importPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-divina-'));

function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

const PROFILE = 'https://readium.org/webpub-manifest/profiles/divina';

// Manga de 4 páginas. Los nombres no siguen el orden de lectura (hay que renombrar), una página
// remota, un vídeo, alternativas por idioma, una transición e índice anidado (tomo → capítulos).
const MANGA = {
  '@context': 'https://readium.org/webpub-manifest/context.jsonld',
  metadata: {
    '@type': 'http://schema.org/ComicStory', conformsTo: PROFILE,
    identifier: 'urn:uuid:3f1c0d4e-0000-4000-8000-000000000001',
    title: { ja: 'テスト', en: 'The Test' }, language: 'jp', readingProgression: 'rtl',
    presentation: { fit: 'contain', clipped: true, spread: 'landscape' },
    translator: [{ name: 'Nadie' }],
    belongsTo: { series: { name: 'Serie de prueba', position: 3 } },
  },
  links: [{ rel: 'self', href: 'manifest.json', type: 'application/divina+json' }],
  readingOrder: [
    { rel: 'cover', href: 'img/cover.png', type: 'image/png', width: 1000, height: 1500, properties: { page: 'center' } },
    { href: 'img/b.png', type: 'image/png', width: '1000', height: '1500', properties: { page: 'right' },
      alternate: [{ href: 'nav/guided.json', type: 'application/guided-navigation+json' }, { href: 'img/b-en.png', type: 'image/png', language: 'en' }] },
    { href: 'https://example.com/remota.png', type: 'image/png' },
    { href: 'img/a.png', type: 'image/png', width: 999, height: 1500, properties: { page: 'left', transitionForward: { type: 'dissolve' } } },
    { href: 'clip.mp4', type: 'video/mp4' },
    { href: 'img/c.png', type: 'image/png', width: 2000, height: 1500, properties: { clipped: false, layers: [] } },
  ],
  toc: [
    { title: 'Portada', href: 'img/cover.png', rel: 'cover' },
    { title: 'Tomo 1', href: 'img/b.png', rel: 'volume', children: [
      { title: 'Capítulo 1', href: 'img/b.png', rel: 'chapter' },
      { title: 'Capítulo 2', href: 'img/c.png#algo', rel: 'chapter' },
    ] },
  ],
};

const GUIDED = {
  guided: [
    {
      imgref: '../img/b.png#xywh=percent:5,5,90,40', role: ['panel'],
      description: { text: 'Dos personajes discuten.' }, character: ['A', 'B'],
      children: [
        { role: ['speechBubble'], imgref: '../img/b.png#xywh=100,100,200,150', text: { plain: 'こんにちは', language: 'ja' }, audioref: 'a.mp3#t=0,2' },
        { role: ['speechBubble'], imgref: '../img/b.png#xywh=100,100,200,150', text: { plain: 'Hello', language: 'en' } },
        { role: ['speechBubble'], text: 'Bocadillo sin posición' },
      ],
    },
    { imgref: '../img/b.png#xywh=percent:5,50,90,45', role: ['panel'], children: [
      { role: ['sound'], imgref: '../img/b.png#xywh=percent:60,60,50,10', text: { ssml: '<emphasis>ドン</emphasis>', language: 'ja' } },
    ] },
    { imgref: '../img/a.png#xywh=pixel:0,0,999,700', role: ['panel', 'raro'] },
  ],
};

test('Divina en carpeta: páginas, Guided Navigation, idiomas, índice y metadatos', async () => {
  const dir = tmp();
  mkdirSync(join(dir, 'img'));
  mkdirSync(join(dir, 'nav'));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(MANGA));
  writeFileSync(join(dir, 'nav/guided.json'), JSON.stringify(GUIDED));
  writeFileSync(join(dir, 'img/cover.png'), png(1000, 1500));
  writeFileSync(join(dir, 'img/b.png'), png(1000, 1500));
  writeFileSync(join(dir, 'img/b-en.png'), png(1000, 1500));
  writeFileSync(join(dir, 'img/a.png'), png(1000, 1500));
  writeFileSync(join(dir, 'img/c.png'), png(2000, 1500));

  const imp = await importPath(join(dir, 'manifest.json'));
  const out = join(dir, 'manga.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);

  const m = imp.manifest;
  assert.equal(m.id, 'urn:uuid:3f1c0d4e-0000-4000-8000-000000000001');
  assert.deepEqual(m.metadata, {
    title: { ja: 'テスト', en: 'The Test' }, series: { title: { ja: 'Serie de prueba' } }, unit: { type: 'issue', number: '3' },
    readingDirection: 'rtl', layout: 'paged',
  });
  // Renombradas al orden de lectura (b va antes que a).
  assert.deepEqual(m.pages.map((p) => [p.id, p.image, p.side, p.spread]), [
    ['p0', 'images/000-cover.png', 'center', undefined],
    ['p1', 'images/001-b.png', 'right', undefined],
    ['p2', 'images/002-a.png', 'left', undefined],
    ['p3', 'images/003-c.png', undefined, true],
  ]);
  assert.deepEqual(imp.files.map((f) => f.name), m.pages.map((p) => p.image), 'solo las páginas van al CBZ');

  const p1 = m.pages[1];
  assert.deepEqual(p1.panels?.map((v) => v.shape), [
    { type: 'rect', x: 0.05, y: 0.05, w: 0.9, h: 0.4 },
    { type: 'rect', x: 0.05, y: 0.5, w: 0.9, h: 0.45 },
  ]);
  // El bocadillo en ja y en en tiene la misma posición: una sola región. La onomatopeya se sale y se recorta.
  assert.deepEqual(p1.texts, [
    { id: 'p1-t1', kind: 'speech', shape: { type: 'rect', x: 0.1, y: 0.0667, w: 0.2, h: 0.1 }, panel: 'p1-v1' },
    { id: 'p1-t2', kind: 'sfx', shape: { type: 'rect', x: 0.6, y: 0.6, w: 0.4, h: 0.1 }, panel: 'p1-v2' },
  ]);
  assert.deepEqual(m.pages[2].panels?.[0].shape, { type: 'rect', x: 0, y: 0, w: 0.999, h: 0.4667 }, 'píxeles sobre el tamaño real (1000), no el declarado (999)');
  assert.deepEqual(m.translations, [
    { id: 'ja', lang: 'ja', lettering: 'image', href: 'koma/ja.json' },
    { id: 'en', lang: 'en', lettering: 'text', href: 'koma/en.json' },
  ]);

  const book = await openKoma(new Uint8Array(readFileSync(out)));
  const ja = await book.translation('ja');
  const en = await book.translation('en');
  assert.deepEqual(ja?.texts, { 'p1-t1': 'こんにちは', 'p1-t2': 'ドン' });
  assert.deepEqual(ja?.source, { type: 'human', by: 'Nadie' });
  assert.equal(ja?.title, 'テスト');
  assert.deepEqual(en?.texts, { 'p1-t1': 'Hello' });

  // Índice: el tomo se aplana a sus capítulos.
  assert.deepEqual(m.contents?.map((c) => [c.id, c.type, c.number, c.start, c.end]), [
    ['cover', 'cover', undefined, 'p0', 'p0'],
    ['ch-1', 'chapter', '1', 'p1', 'p2'],
    ['ch-2', 'chapter', '2', 'p3', 'p3'],
  ]);

  const w = imp.warnings.join(' | ');
  for (const re of [/«jp» corregido a «ja»/, /remotas/, /no son imágenes/, /alternativas/, /transición/, /sin región/, /descripción/,
    /personajes/, /audio/, /recortado/, /no usa.*presentation\.clipped, presentation\.fit, presentation\.spread, properties\.clipped, properties\.layers\./, /subentradas/, /width\/height/, /renombran/, /raro/, /no se incluyen/]) assert.match(w, re);
});

test('.divina empaquetado, tira vertical: unidad episodio y nombres conservados', async () => {
  const dir = tmp();
  const manifest = {
    metadata: { conformsTo: [PROFILE], title: 'Tira', layout: 'scrolled', language: 'ko', belongsTo: { series: [{ name: 'Webtoon', position: 12 }] } },
    readingOrder: [1, 2, 3].map((n) => ({ href: `tramo-${n}.png`, type: 'image/png', properties: { page: 'center' } })),
    toc: [{ title: 'Episode 12', href: 'tramo-1.png' }],
  };
  const files: Record<string, Uint8Array> = { 'manifest.json': strToU8(JSON.stringify(manifest)) };
  for (const n of [1, 2, 3]) files[`tramo-${n}.png`] = png(800, 2400);
  const input = join(dir, 'tira.divina');
  writeFileSync(input, zipSync(files));
  const imp = await importPath(input);
  const out = join(dir, 'tira.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  const m = imp.manifest;
  assert.equal(m.metadata?.layout, 'scrolled');
  assert.deepEqual(m.metadata?.unit, { type: 'episode', number: '12' });
  assert.deepEqual(m.pages.map((p) => [p.image, p.side]), [['tramo-1.png', undefined], ['tramo-2.png', undefined], ['tramo-3.png', undefined]], 'sin side en scrolled (S23)');
  assert.deepEqual(m.contents, [{ id: 'ep-12', type: 'episode', number: '12', title: { ko: 'Episode 12' }, start: 'p1', end: 'p3' }]);
  assert.deepEqual(m.translations, [{ id: 'ko', lang: 'ko', lettering: 'image' }], 'sin textos ni traductor: sin fichero de traducción');
  assert.ok(!imp.warnings.some((w) => /renombran/.test(w)));
});

test('fragmentos #xywh de Media Fragments', () => {
  assert.deepEqual(parseXywh('xywh=percent:10,20,30,40', 500, 500), { type: 'rect', x: 0.1, y: 0.2, w: 0.3, h: 0.4 });
  assert.deepEqual(parseXywh('xywh=50,100,250,200', 500, 1000), { type: 'rect', x: 0.1, y: 0.1, w: 0.5, h: 0.2 });
  assert.deepEqual(parseXywh('t=3&xywh=pixel:0,0,500,500', 500, 500), { type: 'rect', x: 0, y: 0, w: 1, h: 1 });
  const clamped = { n: 0 };
  assert.deepEqual(parseXywh('xywh=percent:90,90,20,20', 100, 100, clamped), { type: 'rect', x: 0.9, y: 0.9, w: 0.1, h: 0.1 });
  assert.equal(clamped.n, 1);
  assert.equal(parseXywh('xywh=percent:120,0,10,10', 100, 100), undefined, 'fuera de la imagen');
  assert.equal(parseXywh('', 100, 100), undefined);
  assert.equal(parseXywh('xywh=-5,0,10,10', 100, 100), undefined, 'negativos no válidos en Media Fragments');
});
