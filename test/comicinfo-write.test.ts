// ComicInfo.xml generado desde koma.json: campos que Koma conoce, orden del esquema, conservación del
// original (con campos propios de Mihon) y coherencia con la regla S18 del validador.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { buildComicInfo, bytesSource, importImages, parseComicInfo, writeCbzBytes, ZipReader, type Manifest } from '../src/index.ts';
import { importPath, writeCbzFile } from '../src/node.ts';

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};

const manifest: Manifest = {
  koma: '0.1', id: 'urn:isbn:978-84-0000-000-2',
  metadata: { title: { es: 'Tomo 3 <especial> & más' }, series: { title: { es: 'Mi Serie' } }, unit: { type: 'volume', number: '3' }, readingDirection: 'rtl', layout: 'paged' },
  contents: [
    { id: 'cover', type: 'cover', start: 'p1', end: 'p1' },
    { id: 'ch-20', type: 'chapter', number: '20', title: { es: 'Capítulo 20' }, start: 'p2', end: 'p2' },
    { id: 'ch-21', type: 'chapter', number: '21', title: { es: 'Capítulo 21' }, start: 'p3', end: 'p3' },
  ],
  translations: [{ id: 'es', lang: 'es', lettering: 'image', href: 'koma/es.json' }],
  pages: [
    { id: 'p1', image: '1.png', width: 1000, height: 1500 },
    { id: 'p2', image: '2.png', width: 2000, height: 1500, spread: true },
    { id: 'p3', image: '3.png', width: 1000, height: 1500 },
  ],
};
const es = { koma: '0.1', id: 'es', lang: 'es', source: { type: 'human' as const, by: 'Ana Traductora' }, texts: {} };

test('ComicInfo.xml nuevo: solo lo que Koma sabe, en el orden del esquema y escapado', () => {
  const xml = buildComicInfo(manifest, [es]);
  const order = [...xml.matchAll(/^ {2}<(\w+)/gm)].map((m) => m[1]);
  assert.deepEqual(order, ['Title', 'Series', 'Volume', 'Translator', 'PageCount', 'LanguageISO', 'Manga', 'Pages', 'GTIN']);
  assert.match(xml, /<Title>Tomo 3 &lt;especial&gt; &amp; más<\/Title>/);
  assert.match(xml, /<Manga>YesAndRightToLeft<\/Manga>/);
  assert.match(xml, /<GTIN>9788400000002<\/GTIN>/);
  assert.match(xml, /<Page Image="0" Type="FrontCover" ImageWidth="1000" ImageHeight="1500" \/>/);
  assert.match(xml, /<Page Image="1" DoublePage="true" Bookmark="Capítulo 20" ImageWidth="2000" ImageHeight="1500" \/>/);
  // Nuestro propio lector de ComicInfo lo entiende igual.
  const ci = parseComicInfo(xml);
  assert.deepEqual([ci.series, ci.volume, ci.manga, ci.languageISO, ci.title], ['Mi Serie', '3', 'YesAndRightToLeft', 'es', 'Tomo 3 <especial> & más']);
  assert.deepEqual(ci.pages.map((p) => [p.image, p.type, p.doublePage, p.bookmark]), [[0, 'FrontCover', undefined, undefined], [1, undefined, true, 'Capítulo 20'], [2, undefined, undefined, 'Capítulo 21']]);
  assert.doesNotMatch(xml, /Writer|Summary|Genre/, 'no se inventan autores, sinopsis ni géneros');
});

test('ComicInfo.xml existente: se conserva y solo se actualizan los campos de Koma', () => {
  const original = `<?xml version="1.0" encoding="utf-8"?>
<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ty="http://www.w3.org/2001/XMLSchema" xmlns:mh="http://www.w3.org/2001/XMLSchema">
  <Title>Viejo título</Title>
  <Series>Mi Serie</Series>
  <Summary>Una sinopsis que hay que conservar.</Summary>
  <Writer>Autora</Writer>
  <Genre>Acción</Genre>
  <Manga>YesAndRightToLeft</Manga>
  <Pages><Page Image="0" Type="FrontCover" /><Page Image="7" /></Pages>
  <ty:PublishingStatusTachiyomi>Ongoing</ty:PublishingStatusTachiyomi>
  <mh:SourceMihon>Fuente</mh:SourceMihon>
</ComicInfo>`;
  const ltr: Manifest = { ...manifest, id: undefined, metadata: { ...manifest.metadata, readingDirection: 'ltr' } };
  const xml = buildComicInfo(ltr, [es], original);
  for (const kept of ['<Summary>Una sinopsis que hay que conservar.</Summary>', '<Writer>Autora</Writer>', '<Genre>Acción</Genre>', '<ty:PublishingStatusTachiyomi>Ongoing</ty:PublishingStatusTachiyomi>', '<mh:SourceMihon>Fuente</mh:SourceMihon>', 'xmlns:ty=']) assert.ok(xml.includes(kept), kept);
  assert.match(xml, /<Title>Tomo 3 &lt;especial&gt; &amp; más<\/Title>/);
  assert.match(xml, /<Manga>Yes<\/Manga>/, 'ya no es de derecha a izquierda');
  assert.doesNotMatch(xml, /Image="7"/, 'las páginas se rehacen');
  const order = [...xml.matchAll(/^\s*<(\w+)[\s>]/gm)].map((m) => m[1]).filter((n) => n !== 'ComicInfo' && n !== 'Page');
  assert.deepEqual(order, ['Title', 'Series', 'Volume', 'Summary', 'Writer', 'Translator', 'Genre', 'PageCount', 'LanguageISO', 'Manga', 'Pages'], 'lo nuevo, en su sitio del esquema');
});

test('CBZ escrito: ComicInfo.xml coherente con koma.json (S18) aunque el original dijera otra cosa', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'koma-ci-'));
  const input = join(dir, 'tomo.cbz');
  writeFileSync(input, zipSync({
    '1.png': png(1000, 1500), '2.png': png(1000, 1500),
    'ComicInfo.xml': strToU8('<ComicInfo><Series>Otra</Series><Volume>2</Volume><Manga>YesAndRightToLeft</Manga><Writer>Quien sea</Writer></ComicInfo>'),
  }));
  const imp = await importPath(input, { readingDirection: 'ltr', unit: { type: 'volume', number: '7' }, series: 'Mi Serie' });
  const out = join(dir, 'tomo.koma.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, [], 'sin avisos S18');
  const zip = await ZipReader.open(bytesSource(new Uint8Array((await import('node:fs')).readFileSync(out))));
  assert.equal(zip.names().filter((n) => /comicinfo/i.test(n)).length, 1, 'un solo ComicInfo.xml');
  const ci = parseComicInfo(new TextDecoder().decode(await zip.read('ComicInfo.xml')));
  assert.deepEqual([ci.series, ci.volume, ci.manga], ['Mi Serie', '7', 'Yes']);
  assert.match(new TextDecoder().decode(await zip.read('ComicInfo.xml')), /<Writer>Quien sea<\/Writer>/);
});

test('se puede desactivar (comicInfo: false)', async () => {
  const files = [{ name: '1.png', read: async () => png(10, 20) }];
  const { manifest: m } = await importImages(files, { readingDirection: 'ltr' });
  const zip = await ZipReader.open(bytesSource(await writeCbzBytes(m, files, [], { comicInfo: false })));
  assert.deepEqual(zip.names(), ['koma.json', '1.png']);
});
