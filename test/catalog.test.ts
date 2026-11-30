// Datos de catálogo (spec §4.2, D26): vocabularios, reparto entre géneros/categorías/etiquetas,
// autoría por roles y su paso por ComicInfo.xml, EPUB, ACBF, Divina y PDF.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { bytesSource, importAcbf, importDivina, importEpub, importPdf, parseComicInfo, ZipReader } from '../src/index.ts';
import { AUTHOR, addCreator, categoryId, classify, genreId, resolveAuthors } from '../src/catalog.ts';
import { importPath, writeCbzFile } from '../src/node.ts';
import { PdfBuilder, fakeJpeg } from './pdfgen.ts';

const png = (w: number, h: number) => {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
};
const file = (name: string, data: string | Uint8Array) => ({ name, read: async () => (typeof data === 'string' ? strToU8(data) : data) });

test('vocabulario: géneros y categorías escritos a mano en español o inglés', () => {
  assert.equal(genreId('Ciencia ficción'), 'science-fiction');
  assert.equal(genreId('Sci-Fi'), 'science-fiction');
  assert.equal(genreId('SLICE OF LIFE'), 'slice-of-life');
  assert.equal(genreId('humor'), 'comedy');
  assert.equal(genreId('Ciberpunk'), undefined);
  assert.equal(categoryId('Bande dessinée'), 'european');
  assert.equal(categoryId('Manhwa'), 'manhwa');
  assert.deepEqual(classify(['Acción', 'Manga', 'Ciberpunk', 'acción'], 'es'), { genres: ['action'], categories: ['manga'], tags: { es: ['Ciberpunk'] } });
});

test('autoría: "autor" genérico es autoría íntegra salvo que otra persona dibuje', () => {
  const solo = [] as Parameters<typeof addCreator>[0];
  addCreator(solo, 'Ana', AUTHOR);
  assert.deepEqual(resolveAuthors(solo), [{ name: { und: 'Ana' }, roles: ['story-and-art'] }]);
  const pair = [] as Parameters<typeof addCreator>[0];
  addCreator(pair, 'Ana', AUTHOR);
  addCreator(pair, 'Bea', 'art');
  addCreator(pair, 'bea', 'colors');
  assert.deepEqual(resolveAuthors(pair), [{ name: { und: 'Ana' }, roles: ['story'] }, { name: { und: 'Bea' }, roles: ['art', 'colors'] }]);
});

test('ComicInfo.xml → Koma → ComicInfo.xml: autoría, sinopsis, géneros y etiquetas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'koma-catalog-'));
  const input = join(dir, 'tomo.cbz');
  writeFileSync(input, zipSync({
    '1.png': png(1000, 1500), '2.png': png(1000, 1500),
    'ComicInfo.xml': strToU8(`<ComicInfo><Series>Serie</Series><Volume>1</Volume><LanguageISO>es</LanguageISO>
      <Summary>Una historia de gatos &amp; perros.</Summary>
      <Writer>Ana Autora</Writer><Penciller>Ana Autora</Penciller><Colorist>Bea Color, Ceci Color</Colorist><Translator>Tere</Translator>
      <Genre>Acción, Sci-Fi, Ciberpunk</Genre><Tags>gatos</Tags><Manga>Yes</Manga></ComicInfo>`),
  }));
  const imp = await importPath(input, { readingDirection: 'ltr' });
  const m = imp.manifest;
  assert.deepEqual(m.metadata?.synopsis, { es: 'Una historia de gatos & perros.' });
  assert.deepEqual(m.metadata?.creators, [
    { name: { es: 'Ana Autora' }, roles: ['story-and-art'] },
    { name: { es: 'Bea Color' }, roles: ['colors'] }, { name: { es: 'Ceci Color' }, roles: ['colors'] },
  ]);
  assert.deepEqual([m.metadata?.genres, m.metadata?.categories, m.metadata?.tags], [['action', 'science-fiction'], ['manga'], { es: ['Ciberpunk', 'gatos'] }]);
  const out = join(dir, 'tomo.koma.cbz');
  await writeCbzFile(out, m, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  const zip = await ZipReader.open(bytesSource(new Uint8Array(readFileSync(out))));
  const ci = parseComicInfo(new TextDecoder().decode(await zip.read('ComicInfo.xml')));
  assert.deepEqual([ci.writer, ci.penciller, ci.colorist, ci.summary, ci.genre, ci.tags, ci.manga, ci.translator],
    ['Ana Autora', 'Ana Autora', 'Bea Color, Ceci Color', 'Una historia de gatos & perros.', 'Acción, Ciencia ficción', 'Ciberpunk, gatos', 'Yes', 'Tere'],
    'el Translator original se conserva; los géneros salen con su etiqueta en el idioma del libro');
});

test('EPUB: dc:creator con rol MARC (EPUB 2 y 3), dc:description y dc:subject', async () => {
  const opf = `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf" version="3.0">
    <metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>T</dc:title><dc:language>en</dc:language>
      <dc:creator id="c1">Writer Person</dc:creator><meta refines="#c1" property="role" scheme="marc:relators">aut</meta>
      <dc:creator opf:role="ill">Artist Person</dc:creator><dc:creator opf:role="trl">Translator Person</dc:creator>
      <dc:description>&lt;p&gt;A &lt;b&gt;short&lt;/b&gt; synopsis.&lt;/p&gt;</dc:description>
      <dc:subject>Comedy</dc:subject><dc:subject>Cats</dc:subject><meta property="rendition:layout">pre-paginated</meta></metadata>
    <manifest><item id="x" href="p.xhtml" media-type="application/xhtml+xml"/><item id="i" href="1.png" media-type="image/png"/></manifest>
    <spine><itemref idref="x"/></spine></package>`;
  const imp = await importEpub([
    file('META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
    file('OEBPS/content.opf', opf), file('OEBPS/p.xhtml', '<html><body><img src="1.png"/></body></html>'), file('OEBPS/1.png', png(800, 1200)),
  ], { readingDirection: 'ltr' });
  const md = imp.manifest.metadata!;
  assert.deepEqual(md.creators, [{ name: { und: 'Writer Person' }, roles: ['story'] }, { name: { und: 'Artist Person' }, roles: ['art'] }], 'sin el traductor');
  assert.deepEqual([md.synopsis, md.genres, md.tags], [{ en: 'A short synopsis.' }, ['comedy'], { en: ['Cats'] }]);
});

test('ACBF: autoría por actividad, annotation por idioma, géneros y palabras clave', async () => {
  const acbf = `<ACBF xmlns="http://www.acbf.info/xml/acbf/1.1"><meta-data><book-info>
    <author activity="Writer"><first-name>Ana</first-name><last-name>A</last-name></author>
    <author activity="Artist"><first-name>Ana</first-name><last-name>A</last-name></author>
    <author activity="Colorist"><nickname>Colo</nickname></author><author activity="Translator" lang="es"><nickname>Tradu</nickname></author>
    <book-title lang="en">X</book-title><genre>humor</genre><genre>manga</genre><genre>politics</genre>
    <annotation lang="en"><p>English synopsis.</p></annotation><annotation lang="es"><p>Sinopsis</p><p>en dos párrafos.</p></annotation>
    <keywords lang="es">Gatos, Aventura</keywords>
    <languages><text-layer lang="en" show="False"/></languages></book-info></meta-data>
    <body><page><image href="1.png"/></page></body></ACBF>`;
  const imp = await importAcbf([file('libro.acbf', acbf), file('1.png', png(800, 1200))]);
  const md = imp.manifest.metadata!;
  assert.deepEqual(md.creators, [{ name: { und: 'Ana A' }, roles: ['story-and-art'] }, { name: { und: 'Colo' }, roles: ['colors'] }]);
  assert.deepEqual(md.synopsis, { en: 'English synopsis.', es: 'Sinopsis\nen dos párrafos.' });
  assert.deepEqual([md.genres, md.categories, md.tags], [['comedy', 'adventure'], ['manga'], { en: ['politics'], es: ['Gatos'] }]);
});

test('Divina: contribuidores de RWPM, description y subject', async () => {
  const manifest = {
    metadata: { conformsTo: 'https://readium.org/webpub-manifest/profiles/divina', title: 'X', language: 'fr', author: 'Auteur', artist: [{ name: 'Dessinatrice' }], colorist: 'Couleurs', description: '<p>Résumé.</p>', subject: ['Aventure', { name: 'Chats' }] },
    readingOrder: [{ href: '1.png', type: 'image/png' }],
  };
  const imp = await importDivina([file('manifest.json', JSON.stringify(manifest)), file('1.png', png(800, 1200))], { readingDirection: 'ltr' });
  const md = imp.manifest.metadata!;
  assert.deepEqual(md.creators, [{ name: { und: 'Auteur' }, roles: ['story'] }, { name: { und: 'Dessinatrice' }, roles: ['art'] }, { name: { und: 'Couleurs' }, roles: ['colors'] }]);
  // El vocabulario de 0.1 tiene etiquetas en español e inglés: «Aventure» (francés) queda como etiqueta libre.
  assert.deepEqual([md.synopsis, md.genres, md.tags], [{ fr: 'Résumé.' }, undefined, { fr: ['Aventure', 'Chats'] }]);
});

test('PDF: /Author y /Keywords', async () => {
  const b = new PdfBuilder();
  const catalog = b.reserve(), pages = b.reserve();
  const im = b.add('<< /Subtype /Image /Width 800 /Height 1200 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>', fakeJpeg(800, 1200));
  const k = b.add(`<< /Type /Page /Parent ${pages} 0 R /Resources << /XObject << /I ${im} 0 R >> >> /Contents ${b.add('<< >>', strToU8('q 595 0 0 842 0 0 cm /I Do Q'))} 0 R >>`);
  b.set(pages, `<< /Type /Pages /Kids [${k} 0 R] /Count 1 /MediaBox [0 0 595 842] >>`);
  b.set(catalog, `<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const info = b.add('<< /Title (T) /Author (Autor Uno; Autora Dos) /Keywords (Terror, Gatos) >>');
  const imp = await importPdf(bytesSource(b.build({ root: catalog, info })), { readingDirection: 'ltr', lang: 'es' });
  const md = imp.manifest.metadata!;
  assert.deepEqual(md.creators, [{ name: { und: 'Autor Uno' }, roles: ['story-and-art'] }, { name: { und: 'Autora Dos' }, roles: ['story-and-art'] }]);
  assert.deepEqual([md.genres, md.tags], [['horror'], { es: ['Gatos'] }]);
});
