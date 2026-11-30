// Importador PDF → Koma con PDF sintéticos: extracción sin recomprimir, imágenes sin pérdida a PNG,
// índice clásico y en flujo, actualizaciones incrementales, índices rotos, marcadores, páginas que
// hay que renderizar y PDF cifrados. Resultados validados con koma-validate.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { unzlibSync, zlibSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { bytesSource, ImportError, importPdf, openKoma, type InputFile } from '../src/index.ts';
import { importPath, renderPdfPage, writeCbzFile } from '../src/node.ts';
import { appendUpdate, fakeJpeg, hex, PdfBuilder, predicted, utf16 } from './pdfgen.ts';

const enc = (s: string) => new TextEncoder().encode(s);
const tmp = () => mkdtempSync(join(tmpdir(), 'koma-pdf-'));

function pngHeader(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  b.set([8, 2, 0, 0, 0], 24);
  return b;
}

/** Trozos de un PNG: cabecera, paleta y filas (sin el byte de filtro, que aquí siempre es 0). */
function pngParts(png: Uint8Array) {
  const dv = new DataView(png.buffer, png.byteOffset);
  let palette: Uint8Array | undefined;
  const idat: Uint8Array[] = [];
  let ihdr: Uint8Array | undefined;
  for (let o = 8; o < png.length;) {
    const len = dv.getUint32(o);
    const type = new TextDecoder().decode(png.subarray(o + 4, o + 8));
    const data = png.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') ihdr = data;
    if (type === 'PLTE') palette = data;
    if (type === 'IDAT') idat.push(data);
    o += 12 + len;
  }
  const hv = new DataView(ihdr!.buffer, ihdr!.byteOffset);
  const width = hv.getUint32(0), height = hv.getUint32(4), depth = ihdr![8], color = ihdr![9];
  const raw = unzlibSync(idat.length === 1 ? idat[0] : Uint8Array.from(idat.flatMap((x) => [...x])));
  const channels = { 0: 1, 2: 3, 3: 1, 6: 4 }[color as 0 | 2 | 3 | 6]!;
  const rowLen = Math.ceil((width * channels * depth) / 8);
  const rows: Uint8Array[] = [];
  for (let y = 0; y < height; y++) {
    const f = raw[y * (rowLen + 1)];
    const row = raw.slice(y * (rowLen + 1) + 1, (y + 1) * (rowLen + 1));
    if (f === 1) for (let i = channels; i < row.length; i++) row[i] = (row[i] + row[i - channels]) & 0xff; // predictor "sub"
    rows.push(row);
  }
  return { width, height, depth, color, palette, rows };
}

const page = (parent: number, xobjects: string, contents: number, extra = '') =>
  `<< /Type /Page /Parent ${parent} 0 R /Resources << /XObject << ${xobjects} >> >> /Contents ${contents} 0 R${extra} >>`;

test('PDF clásico: JPEG sin recomprimir, imágenes sin pérdida como PNG, marcadores y metadatos', async () => {
  const b = new PdfBuilder();
  const catalog = b.reserve(), pages = b.reserve();
  const jpg1 = fakeJpeg(1000, 1500, 1), jpg6 = fakeJpeg(2000, 1500, 6);
  const rgb = new Uint8Array(4 * 3 * 3).map((_, i) => (i * 37) % 256);
  const gray = Uint8Array.from([0, 50, 100, 150, 200, 250]);
  const im = [
    b.add('<< /Type /XObject /Subtype /Image /Width 1000 /Height 1500 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>', jpg1),
    b.add('<< /Type /XObject /Subtype /Image /Width 4 /Height 3 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /DecodeParms << /Predictor 15 /Colors 3 /Columns 4 >> >>', predicted(rgb, 12, 3)),
    b.add('<< /Subtype /Image /Width 3 /Height 2 /ColorSpace /DeviceGray /BitsPerComponent 8 /Decode [1 0] /Filter /FlateDecode >>', zlibSync(gray)),
    b.add('<< /Subtype /Image /Width 4 /Height 2 /ColorSpace [/Indexed /DeviceRGB 2 <ff000000ff000000ff>] /BitsPerComponent 4 /Filter /FlateDecode >>', zlibSync(Uint8Array.from([0x01, 0x21, 0x22, 0x01]))),
    b.add('<< /Subtype /Image /Width 8 /Height 2 /ImageMask true /Filter /FlateDecode >>', zlibSync(Uint8Array.from([0xaa, 0xf0]))),
    b.add('<< /Subtype /Image /Width 2000 /Height 1500 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter [/ASCIIHexDecode /DCTDecode] >>', enc(hex(jpg6) + '>')),
  ];
  const kids = im.map((n, k) => {
    // La primera, centrada en la hoja con márgenes (otra proporción); la última, apaisada.
    const cm = k === 0 ? '561 0 0 842 17 0' : k === 5 ? '595 0 0 446 0 198' : '595 0 0 842 0 0';
    const c = b.add('<< >>', enc(`q ${cm} cm /Im Do Q`));
    return b.add(page(pages, `/Im ${n} 0 R`, c));
  });
  b.set(pages, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} /MediaBox [0 0 595 842] >>`);
  const outlines = b.reserve();
  const o1 = b.reserve(), o2 = b.reserve();
  b.set(o1, `<< /Title (Cap\\355tulo 1) /Parent ${outlines} 0 R /Next ${o2} 0 R /Dest [${kids[0]} 0 R /Fit] >>`);
  b.set(o2, `<< /Title ${utf16('Capítulo 2')} /Parent ${outlines} 0 R /Prev ${o1} 0 R /A << /S /GoTo /D (cap2) >> >>`);
  b.set(outlines, `<< /Type /Outlines /First ${o1} 0 R /Last ${o2} 0 R /Count 2 >>`);
  b.set(catalog, `<< /Type /Catalog /Pages ${pages} 0 R /Outlines ${outlines} 0 R /Names << /Dests << /Names [(cap2) [${kids[3]} 0 R /XYZ 0 0 0]] >> >> /ViewerPreferences << /Direction /R2L >> >>`);
  const info = b.add(`<< /Title ${utf16('Prueba – ñ')} /Producer (pruebas) >>`);

  const dir = tmp();
  const pdf = join(dir, 'prueba.pdf');
  writeFileSync(pdf, b.build({ root: catalog, info }));
  const imp = await importPath(pdf);
  const out = join(dir, 'prueba.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
  assert.deepEqual(imp.warnings, [], imp.warnings.join(' | '));

  const m = imp.manifest;
  assert.deepEqual(m.pages.map((p) => [p.image, p.width, p.height, !!p.spread]), [
    ['001.jpg', 1000, 1500, false], ['002.png', 4, 3, false], ['003.png', 3, 2, false], ['004.png', 4, 2, false], ['005.png', 8, 2, false], ['006.jpg', 2000, 1500, false],
  ], 'la mayoría de páginas de esta prueba son apaisadas: ninguna doble (markSpreads)');
  assert.equal(m.metadata?.readingDirection, 'rtl', '/ViewerPreferences /Direction /R2L');
  assert.deepEqual(m.metadata?.title, { und: 'Prueba – ñ' });
  assert.deepEqual(m.contents?.map((c) => [c.id, c.type, c.number, c.start, c.end, c.title?.und]), [
    ['ch-1', 'chapter', '1', 'p1', 'p3', 'Capítulo 1'],
    ['ch-2', 'chapter', '2', 'p4', 'p6', 'Capítulo 2'],
  ]);

  const book = await openKoma(new Uint8Array(readFileSync(out)));
  const bytes = async (k: number) => (await book.pageImage(k)).bytes;
  assert.deepEqual(await bytes(0), jpg1, 'JPEG copiado byte a byte');
  assert.deepEqual(await bytes(5), jpg6, 'JPEG tras quitar ASCIIHex, byte a byte');
  const p2 = pngParts(await bytes(1));
  assert.deepEqual([p2.color, p2.depth], [2, 8]);
  assert.deepEqual(Uint8Array.from(p2.rows.flatMap((r) => [...r])), rgb, 'RGB con predictor: datos comprimidos reutilizados');
  const p3 = pngParts(await bytes(2));
  assert.deepEqual([...p3.rows[0], ...p3.rows[1]], [...gray].map((v) => 255 - v), '/Decode [1 0] invierte el gris');
  const p4 = pngParts(await bytes(3));
  assert.deepEqual([p4.color, p4.depth, [...p4.palette!]], [3, 4, [255, 0, 0, 0, 255, 0, 0, 0, 255]]);
  assert.deepEqual(p4.rows.map((r) => [...r]), [[0x01, 0x21], [0x22, 0x01]]);
  const p5 = pngParts(await bytes(4));
  assert.deepEqual([p5.color, p5.depth, p5.rows.map((r) => [...r])], [0, 1, [[0xaa], [0xf0]]], 'máscara: 0 pinta negro, 1 deja blanco');
});

/** PDF 1.5 con índice en flujo, objetos comprimidos y una actualización incremental. */
function complexPdf() {
  const b = new PdfBuilder();
  const catalog = b.reserve(), pages = b.reserve();
  const img = (w: number, h: number, tag: number) => b.add(`<< /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>`, fakeJpeg(w, h, tag));
  const a = img(1000, 1500, 1), top = img(1000, 750, 2), bottom = img(1000, 750, 3), c = img(1000, 1500, 4), r = img(1500, 1000, 5), d = img(1000, 1500, 7);
  const jpx = b.add('<< /Subtype /Image /Width 10 /Height 10 /Filter /JPXDecode >>', enc('no es un JPEG 2000 de verdad'));
  const form = b.add(`<< /Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /I ${a} 0 R >> >> >>`, enc('/I Do'));
  const content = (s: string) => b.add('<< /Filter /FlateDecode >>', zlibSync(enc(s)));
  const full = 'q 595 0 0 842 0 0 cm';
  const kids = [
    b.add(page(pages, `/F ${form} 0 R`, content(`${full} /F Do Q`))), // 1: imagen dentro de un formulario
    b.add(page(pages, `/A ${top} 0 R /B ${bottom} 0 R`, content('q 595 0 0 421 0 421 cm /A Do Q q 595 0 0 421 0 0 cm /B Do Q'))), // 2: dos imágenes
    b.add(page(pages, '', content('0 0 1 rg 10 10 100 100 re f BT /F1 12 Tf 50 50 Td (Hola) Tj ET'))), // 3: vectorial
    b.add(page(pages, `/I ${c} 0 R`, content(`${full} /I Do Q BT /F1 12 Tf 50 50 Td (Encima) Tj ET`))), // 4: texto encima
    b.add(page(pages, `/I ${r} 0 R`, content(`${full} /I Do Q`), ' /Rotate 90')), // 5: girada
    b.add(page(pages, `/I ${jpx} 0 R`, content(`${full} /I Do Q`))), // 6: JPEG 2000
    b.add(page(pages, `/I ${d} 0 R`, content(`${full} /I Do Q BT 3 Tr /F1 12 Tf 50 50 Td (OCR invisible) Tj ET`))), // 7: con capa OCR invisible
  ];
  b.set(pages, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} /MediaBox [0 0 595 842] >>`);
  b.set(catalog, `<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const info = b.add('<< /Title (Antiguo) >>');
  const base = b.build({ root: catalog, info, xrefStream: true });
  return appendUpdate(base, [{ n: info, body: '<< /Title (Título nuevo) >>'.replace('í', '\\355') }], catalog, info);
}

test('PDF 1.5: índice en flujo, actualización incremental y páginas que hay que renderizar', async () => {
  const calls: [number, number][] = [];
  const imp = await importPdf(bytesSource(complexPdf()), {
    render: async (k, dpi) => { calls.push([k, dpi]); return pngHeader(1240, 1754); },
    convert: async (_b, ext) => (ext === 'jp2' ? pngHeader(10, 10) : undefined),
  });
  const m = imp.manifest;
  assert.deepEqual(m.metadata?.title, { und: 'Título nuevo' }, 'la actualización incremental manda');
  assert.deepEqual(m.pages.map((p) => [p.image, p.width, p.height]), [
    ['001.jpg', 1000, 1500], ['002.png', 1240, 1754], ['003.png', 1240, 1754], ['004.png', 1240, 1754], ['005.png', 1240, 1754], ['006.png', 10, 10], ['007.jpg', 1000, 1500],
  ]);
  assert.deepEqual(calls.map((c) => c[0]), [1, 2, 3, 4], 'se renderizan: dos imágenes, vectorial, texto encima y girada');
  assert.equal(calls[0][1], 121, 'resolución para que la página mida como las demás (1000 px de ancho)');
  const w = imp.warnings.join(' | ');
  assert.match(w, /4 página\(s\) renderizadas.*varias imágenes.*sin imágenes.*: 2, 3, 4, 5/);
  assert.match(w, /1 página\(s\) en JPEG 2000 convertidas a PNG.*: 6/);
  assert.match(w, /dirección de lectura/);
});

test('PDF 1.5 sin programas para renderizar: imagen principal, avisos y páginas omitidas', async () => {
  const imp = await importPdf(bytesSource(complexPdf()), { readingDirection: 'ltr' });
  assert.deepEqual(imp.manifest.pages.map((p) => [p.id, p.image]), [['p1', '001.jpg'], ['p2', '002.jpg'], ['p3', '004.jpg'], ['p4', '005.jpg'], ['p5', '007.jpg']]);
  const w = imp.warnings.join(' | ');
  assert.match(w, /1 página\(s\) que no son una sola imagen \(varias imágenes\) se importan con su imagen principal.*: 2/);
  assert.match(w, /2 página\(s\) sin imagen que extraer \(sin imágenes \(texto o dibujo vectorial\), JPEG 2000\) se omiten.*: 3, 6/);
  assert.match(w, /1 página\(s\) giradas.*: 5/);
  assert.match(w, /1 página\(s\) con texto o dibujo encima.*: 4/);
  assert.doesNotMatch(w, /: 7/, 'la capa OCR invisible no cuenta');
});

test('PDF con el índice roto y /Length erróneo: se reconstruye', async () => {
  for (const xrefStream of [false, true]) {
    const b = new PdfBuilder();
    const catalog = b.reserve(), pages = b.reserve();
    const im = b.add('<< /Subtype /Image /Width 800 /Height 1200 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode >>', fakeJpeg(800, 1200, 9));
    const c = b.add('<< >>', enc('q 595 0 0 842 0 0 cm /I Do Q'));
    const p = b.add(page(pages, `/I ${im} 0 R`, c));
    b.set(pages, `<< /Type /Pages /Kids [${p} 0 R] /Count 1 /MediaBox [0 0 595 842] >>`);
    b.set(catalog, `<< /Type /Catalog /Pages ${pages} 0 R >>`);
    const imp = await importPdf(bytesSource(b.build({ root: catalog, xrefStream, breakStartxref: true, wrongLength: [im, c] })), { readingDirection: 'ltr' });
    assert.deepEqual(imp.manifest.pages.map((x) => [x.width, x.height]), [[800, 1200]], `xrefStream=${xrefStream}`);
    assert.match(imp.warnings.join(' '), /reconstruido/);
    assert.deepEqual(await imp.files[0].read(), fakeJpeg(800, 1200, 9), '/Length erróneo: se corta en endstream');
  }
});

test('PDF cifrado o que no es PDF: error claro', async () => {
  const b = new PdfBuilder();
  const catalog = b.reserve();
  b.set(catalog, '<< /Type /Catalog >>');
  await assert.rejects(importPdf(bytesSource(b.build({ root: catalog, trailerExtra: ' /Encrypt << /Filter /Standard /V 2 >>' }))), (e: Error) => e instanceof ImportError && /cifrado/.test(e.message));
  await assert.rejects(importPdf(bytesSource(enc('esto no es un PDF'))), (e: Error) => e instanceof ImportError && /No es un PDF/.test(e.message));
});

test('Node: una página vectorial se renderiza con un programa del sistema', async (t) => {
  const b = new PdfBuilder();
  const catalog = b.reserve(), pages = b.reserve();
  const im = b.add('<< /Subtype /Image /Width 1000 /Height 1500 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode >>', fakeJpeg(1000, 1500));
  const k1 = b.add(page(pages, `/I ${im} 0 R`, b.add('<< >>', enc('q 595 0 0 842 0 0 cm /I Do Q'))));
  const k2 = b.add(`<< /Type /Page /Parent ${pages} 0 R /Contents ${b.add('<< >>', enc('0 0 1 rg 100 100 395 642 re f'))} 0 R >>`);
  b.set(pages, `<< /Type /Pages /Kids [${k1} 0 R ${k2} 0 R] /Count 2 /MediaBox [0 0 595 842] >>`);
  b.set(catalog, `<< /Type /Catalog /Pages ${pages} 0 R >>`);
  const dir = tmp();
  const pdf = join(dir, 'vector.pdf');
  writeFileSync(pdf, b.build({ root: catalog }));
  if (!(await renderPdfPage(pdf, 1, 72))) { t.skip('no hay ningún programa para renderizar PDF en este sistema'); return; }
  const imp = await importPath(pdf, { readingDirection: 'ltr' });
  await imp.close();
  const p2 = imp.manifest.pages[1];
  assert.equal(p2.image, '002.png');
  assert.ok(Math.abs(p2.width - 1000) <= 2 && Math.abs(p2.height - 1415) <= 3, `${p2.width}×${p2.height}`);
  const png = await (imp.files[1] as InputFile).read();
  assert.equal(png[1], 0x50, 'PNG');
});
