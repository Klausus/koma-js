// Importador EPUB → Koma con EPUB sintéticos: EPUB 3 de diseño fijo (manga RTL, dobles páginas,
// SVG, Panel View de KCC, índice anidado, serie), EPUB 2 con NCX y serie de Calibre, DRM y libros de texto.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { importPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-epub-'));

function png(w: number, h: number, tag = 0) {
  const b = new Uint8Array(34);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  b[33] = tag;
  return b;
}

const CONTAINER = '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>';
const xhtml = (body: string) => `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Página &amp; más</title></head><body>${body}</body></html>`;

function epub(files: Record<string, string | Uint8Array>) {
  const z: Record<string, Uint8Array | [Uint8Array, { level: 0 }]> = { mimetype: [strToU8('application/epub+zip'), { level: 0 }], 'META-INF/container.xml': strToU8(CONTAINER) };
  for (const [k, v] of Object.entries(files)) z[k] = typeof v === 'string' ? strToU8(v) : v;
  return zipSync(z);
}

test('EPUB 3 de diseño fijo (manga): páginas, RTL, dobles páginas, índice, serie y portada', async () => {
  // Los nombres de las imágenes no siguen el orden de lectura: hay que renombrarlas.
  const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="id">urn:isbn:9780000000001</dc:identifier>
    <dc:title>Manga de prueba 3</dc:title><dc:language>ja</dc:language>
    <meta property="rendition:layout">pre-paginated</meta>
    <meta property="belongs-to-collection" id="c1">Manga de prueba</meta>
    <meta refines="#c1" property="collection-type">series</meta>
    <meta refines="#c1" property="group-position">3</meta>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="cover" href="Images/zz-cover.png" media-type="image/png" properties="cover-image"/>
    <item id="i1" href="Images/b.png" media-type="image/png"/><item id="i2" href="Images/a.png" media-type="image/png"/>
    <item id="i3" href="Images/c.png" media-type="image/png"/><item id="i4" href="Images/d.png" media-type="image/png"/>
    <item id="x1" href="Text/p1.xhtml" media-type="application/xhtml+xml"/><item id="x2" href="Text/p2.xhtml" media-type="application/xhtml+xml"/>
    <item id="x3" href="Text/p3.xhtml" media-type="application/xhtml+xml"/><item id="x4" href="Text/p4.xhtml" media-type="application/xhtml+xml"/>
    <item id="x5" href="Text/aviso.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine page-progression-direction="rtl">
    <itemref idref="x1" properties="page-spread-left"/><itemref idref="x2" properties="rendition:page-spread-right"/>
    <itemref idref="x3"/><itemref idref="x4" properties="rendition:page-spread-center"/><itemref idref="x5"/>
  </spine>
</package>`;
  const nav = xhtml(`<nav epub:type="toc"><ol>
    <li><a href="Text/p1.xhtml">Tomo 3</a><ol>
      <li><a href="Text/p1.xhtml#top">Capítulo 20</a></li>
      <li><a href="Text/p3.xhtml">Capítulo 21</a></li>
    </ol></li></ol></nav>`);
  const kccPage = (img: string) => xhtml(`<div style="display:none;">.</div><div><img width="1000" height="1500" src="../Images/${img}"/></div>
    <div id="PV"><div id="PV-TL"><a class="app-amzn-magnify" data-app-amzn-magnify='{"targetId":"PV-TL-P", "ordinal":1}'></a></div></div>
    <div class="PV-P" id="PV-TL-P"><img src="../Images/${img}" width="1500" height="2250"/></div>`);
  const dir = tmp();
  const input = join(dir, 'Manga 3.epub');
  writeFileSync(input, epub({
    'OEBPS/content.opf': opf, 'OEBPS/nav.xhtml': nav,
    'OEBPS/Text/p1.xhtml': kccPage('b.png'), 'OEBPS/Text/p2.xhtml': kccPage('a.png'),
    'OEBPS/Text/p3.xhtml': xhtml('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 2000 1500"><image width="2000" height="1500" xlink:href="../Images/c.png"/></svg>'),
    'OEBPS/Text/p4.xhtml': xhtml('<img src="../Images/d.png"/><p>Una nota del traductor que no está dentro de la imagen.</p>'),
    'OEBPS/Text/aviso.xhtml': xhtml('<p>Página solo de texto</p>'),
    'OEBPS/Images/zz-cover.png': png(1000, 1500, 9), 'OEBPS/Images/b.png': png(1000, 1500, 1), 'OEBPS/Images/a.png': png(1000, 1500, 2),
    'OEBPS/Images/c.png': png(2000, 1500, 3), 'OEBPS/Images/d.png': png(1000, 1500, 4),
    'OEBPS/fonts/f.ttf': strToU8('fuente'), 'OEBPS/style.css': strToU8('body{}'),
  }));
  const imp = await importPath(input);
  const out = join(dir, 'Manga 3.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);

  const m = imp.manifest;
  assert.deepEqual(m.metadata, {
    title: { ja: 'Manga de prueba 3' }, series: { title: { ja: 'Manga de prueba' } }, unit: { type: 'volume', number: '3' }, readingDirection: 'rtl', layout: 'paged',
  });
  assert.deepEqual(m.translations, [{ id: 'ja', lang: 'ja', lettering: 'image' }]);
  assert.deepEqual(m.pages.map((p) => [p.id, p.image, p.side, !!p.spread]), [
    ['p1', 'images/000-zz-cover.png', undefined, false],
    ['p2', 'images/001-b.png', 'left', false],
    ['p3', 'images/002-a.png', 'right', false],
    ['p4', 'images/003-c.png', undefined, true],
    ['p5', 'images/004-d.png', 'center', false],
  ]);
  assert.deepEqual(imp.files.map((f) => f.name), m.pages.map((p) => p.image), 'solo las imágenes de página: ni XHTML, ni CSS, ni fuentes');
  assert.deepEqual(m.contents?.map((c) => [c.id, c.number, c.start, c.end]), [['ch-20', '20', 'p2', 'p3'], ['ch-21', '21', 'p4', 'p5']]);
  const w = imp.warnings.join(' | ');
  for (const re of [/portada.*primera página/, /renombran/, /1 página\(s\) del EPUB con texto propio/, /1 página\(s\) del EPUB solo de texto/, /Panel View.*no viñetas/, /varios niveles/]) assert.match(w, re);
  assert.doesNotMatch(w, /sentido de lectura/);
});

test('EPUB 2 con NCX, serie de Calibre y primary-writing-mode', async () => {
  const opf = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:opf="http://www.idpf.org/2007/opf">
    <dc:title>Cómic dos</dc:title><dc:language>es</dc:language>
    <meta name="calibre:series" content="Serie Calibre"/><meta name="calibre:series_index" content="2.0"/>
    <meta name="fixed-layout" content="true"/><meta name="primary-writing-mode" content="horizontal-rl"/>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    ${[1, 2, 3].map((n) => `<item id="x${n}" href="p${n}.xhtml" media-type="application/xhtml+xml"/><item id="i${n}" href="${n}.jpg" media-type="image/jpeg"/>`).join('')}
  </manifest>
  <spine toc="ncx">${[1, 2, 3].map((n) => `<itemref idref="x${n}"/>`).join('')}</spine>
</package>`;
  const ncx = `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><navMap>
    <navPoint id="a" playOrder="1"><navLabel><text>Portada</text></navLabel><content src="p1.xhtml"/></navPoint>
    <navPoint id="b" playOrder="2"><navLabel><text>Capítulo 1</text></navLabel><content src="p2.xhtml"/></navPoint>
  </navMap></ncx>`;
  const jpeg = (w: number, h: number) => Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0, 17, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
  const files: Record<string, string | Uint8Array> = { 'OEBPS/content.opf': opf, 'OEBPS/toc.ncx': ncx };
  for (const n of [1, 2, 3]) { files[`OEBPS/p${n}.xhtml`] = xhtml(`<img src="${n}.jpg" alt=""/>`); files[`OEBPS/${n}.jpg`] = jpeg(800, 1200); }
  const dir = tmp();
  writeFileSync(join(dir, 'c2.kepub.epub'), epub(files));
  const imp = await importPath(join(dir, 'c2.kepub.epub'));
  await imp.close();
  const m = imp.manifest;
  assert.equal(m.metadata?.readingDirection, 'rtl', 'horizontal-rl');
  assert.deepEqual([m.metadata?.series, m.metadata?.unit], [{ title: { es: 'Serie Calibre' } }, { type: 'volume', number: '2' }]);
  assert.deepEqual(m.pages.map((p) => p.image), ['OEBPS/1.jpg', 'OEBPS/2.jpg', 'OEBPS/3.jpg'], 'nombres ya en orden: se conservan');
  assert.deepEqual(m.contents?.map((c) => [c.id, c.type, c.start, c.end]), [['cover', 'cover', 'p1', 'p1'], ['ch-1', 'chapter', 'p2', 'p3']]);
});

test('EPUB con DRM o sin imágenes: error claro', async () => {
  const opf = (img: boolean) => `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>X</dc:title></metadata>
    <manifest><item id="x" href="p.xhtml" media-type="application/xhtml+xml"/>${img ? '<item id="i" href="1.png" media-type="image/png"/>' : ''}</manifest><spine><itemref idref="x"/></spine></package>`;
  const dir = tmp();
  writeFileSync(join(dir, 'drm.epub'), epub({
    'OEBPS/content.opf': opf(true), 'OEBPS/p.xhtml': xhtml('<img src="1.png"/>'), 'OEBPS/1.png': png(10, 10),
    'META-INF/encryption.xml': '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:CipherData><enc:CipherReference URI="OEBPS/1.png"/></enc:CipherData></enc:EncryptedData></encryption>',
  }));
  await assert.rejects(importPath(join(dir, 'drm.epub')), /DRM/);
  writeFileSync(join(dir, 'novela.epub'), epub({ 'OEBPS/content.opf': opf(false), 'OEBPS/p.xhtml': xhtml('<p>Érase una vez…</p>') }));
  await assert.rejects(importPath(join(dir, 'novela.epub')), /libro de texto/);
});
