// Importador ACBF → Koma con documentos ACBF sintéticos (el ejemplo oficial, Craphound, tiene
// licencia no comercial y solo se usa en pruebas locales). Resultados validados con koma-validate.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { openKoma, parseXml, textOf, XmlError } from '../src/index.ts';
import { importPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-acbf-'));

function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

const ACBF = `<?xml version="1.0" encoding="UTF-8"?>
<!-- Documento ACBF sintético -->
<ACBF xmlns="http://www.acbf.info/xml/acbf/1.1">
  <style type="text/css">text-area { font-family: Arial }</style>
  <meta-data>
    <book-info>
      <author activity="Writer"><first-name>Ana</first-name><last-name>Autora</last-name></author>
      <author activity="Translator" lang="es"><first-name>Tomás</first-name><last-name>Traductor</last-name></author>
      <book-title lang="en">The Test</book-title>
      <book-title lang="es">La prueba</book-title>
      <coverpage><image href="cover.png"/></coverpage>
      <languages>
        <text-layer lang="en" show="False"/>
        <text-layer lang="es" show="True"/>
      </languages>
      <sequence title="Test Series" volume="2">5</sequence>
      <reading-direction>RTL</reading-direction>
    </book-info>
  </meta-data>
  <body bgcolor="#000000">
    <page>
      <title lang="en">Chapter 1</title>
      <title lang="es">Capítulo 1</title>
      <image href="pages/p1.png"/>
      <frame points="0,0 500,0 500,400 0,400"/>
      <frame points="0,420 1000,400 1000,1500 0,1500"/>
      <text-layer lang="en" bgcolor="#FFFFEE">
        <text-area points="50,50 250,50 250,150 50,150"><p>Hello <emphasis>there</emphasis>!</p><p>Second line &amp; more.</p></text-area>
        <text-area points="600,600 800,600 800,700 600,700" type="commentary" inverted="true"><p>NARRATION<a href="#r1">[*]</a></p></text-area>
        <text-area points="100,1000 300,1000 300,1100" type="sound" text-rotation="15"><p>BOOM</p></text-area>
        <text-area points="700,1200 900,1200 900,1300 700,1300" type="code" transparent="true"><p>01010</p></text-area>
      </text-layer>
      <text-layer lang="es">
        <text-area points="50,50 250,50 250,150 50,150"><p>¡Hola, <strong>tú</strong>!</p><p>Segunda línea y más.</p></text-area>
        <text-area points="600,600 800,600 800,700 600,700" type="commentary" inverted="true"><p>NARRACIÓN</p></text-area>
        <text-area points="400,1400 600,1400 600,1480 400,1480" type="sign"><p>Cartel solo en español</p></text-area>
      </text-layer>
      <jump page="2" points="900,1400 1000,1400 1000,1500 900,1500"/>
    </page>
    <page transition="fade">
      <title lang="en">Chapter 2</title>
      <image href="pages/p2.png"/>
      <frame points="10,10 990,10 990,1490 10,1490"/>
    </page>
  </body>
  <references><reference id="r1"><p>Una nota.</p></reference></references>
</ACBF>`;

test('ACBF dentro de un CBZ: viñetas, regiones, idiomas, índice y metadatos', async () => {
  const dir = tmp();
  const input = join(dir, 'prueba.cbz');
  writeFileSync(input, zipSync({ 'libro.acbf': strToU8(ACBF), 'cover.png': png(1000, 1500), 'pages/p1.png': png(1000, 1500), 'pages/p2.png': png(1000, 1500) }));
  const imp = await importPath(input);
  const out = join(dir, 'prueba.koma.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();

  const r = validatePackage(openCbz(out));
  // Único aviso esperado: el cartel solo existe en español, así que la traducción rotulada (inglés)
  // no tiene texto para esa región (S16). Es correcto con estos datos.
  assert.deepEqual(r.issues.map((i) => `${i.level}:${i.rule} ${i.file}`), ['warning:S16 koma/en.json'], JSON.stringify(r.issues));

  const m = imp.manifest;
  assert.deepEqual(m.pages.map((p) => p.id), ['p0', 'p1', 'p2']);
  assert.equal(m.metadata?.readingDirection, 'rtl', '<reading-direction> no estándar del editor ACBF');
  assert.deepEqual(m.metadata?.title, { en: 'The Test', es: 'La prueba' });
  assert.deepEqual(m.metadata?.series, { title: { en: 'Test Series' } });
  assert.deepEqual(m.metadata?.unit, { type: 'volume', number: '2' });
  assert.deepEqual(m.translations, [
    { id: 'en', lang: 'en', lettering: 'image', href: 'koma/en.json' },
    { id: 'es', lang: 'es', lettering: 'text', href: 'koma/es.json' },
  ]);

  const p1 = m.pages[1];
  assert.deepEqual(p1.panels?.[0].shape, { type: 'rect', x: 0, y: 0, w: 0.5, h: 0.2667 });
  assert.equal(p1.panels?.[1].shape.type, 'polygon');
  // 5 regiones: 2 compartidas en/es, 2 solo en inglés y 1 solo en español.
  assert.deepEqual(p1.texts?.map((t) => [t.id, t.kind, t.panel]), [
    ['p1-t1', 'speech', 'p1-v1'], ['p1-t2', 'caption', 'p1-v2'], ['p1-t3', 'sfx', 'p1-v2'], ['p1-t4', 'x-acbf-code', 'p1-v2'], ['p1-t5', 'sign', 'p1-v2'],
  ]);
  assert.deepEqual(p1.texts?.[0].style, { background: '#FFFFEE' }, 'color de la capa');
  assert.deepEqual(p1.texts?.[1].style, { background: '#FFFFEE', color: '#FFFFFF' }, 'texto invertido');
  assert.equal(p1.texts?.[2].rotation, 15);
  assert.deepEqual(p1.texts?.[3].style, { background: 'none' }, 'transparente: sin fondo');

  const book = await openKoma(new Uint8Array((await import('node:fs')).readFileSync(out)));
  const en = await book.translation('en');
  const es = await book.translation('es');
  assert.equal(en?.texts['p1-t1'], 'Hello there!\nSecond line & more.');
  assert.equal(es?.texts['p1-t1'], '¡Hola, tú!\nSegunda línea y más.');
  assert.equal(es?.texts['p1-t5'], 'Cartel solo en español');
  assert.equal(en?.texts['p1-t5'], undefined);
  assert.deepEqual(es?.source, { type: 'human', by: 'Tomás Traductor', from: 'en' });
  assert.deepEqual(en?.source, { type: 'original' });

  assert.deepEqual(m.contents?.map((c) => [c.id, c.type, c.number, c.start, c.end, c.title]), [
    ['cover', 'cover', undefined, 'p0', 'p0', undefined],
    ['ch-1', 'chapter', '1', 'p1', 'p1', { en: 'Chapter 1', es: 'Capítulo 1' }],
    ['ch-2', 'chapter', '2', 'p2', 'p2', { en: 'Chapter 2' }],
  ]);
  const w = imp.warnings.join(' | ');
  for (const re of [/marcado interno/, /notas/, /salto/, /transición/, /hoja de estilo/]) assert.match(w, re);
  assert.ok(imp.files.some((f) => f.name === 'libro.acbf'), 'el .acbf se conserva para los visores ACBF');
});

test('.acbf suelto con imágenes incrustadas en base64', async () => {
  const b64 = (b: Uint8Array) => Buffer.from(b).toString('base64').replace(/(.{60})/g, '$1\n');
  const doc = `<?xml version="1.0"?>
<ACBF xmlns="http://www.acbf.info/xml/acbf/1.1">
  <meta-data><book-info><book-title>Incrustado</book-title><coverpage><image href="#portada"/></coverpage></book-info></meta-data>
  <body><page><image href="#pag1"/><text-layer lang="pt-br"><text-area points="1,1 50,1 50,20 1,20"><p>Oi</p></text-area></text-layer></page></body>
  <data>
    <binary id="portada" content-type="image/png">${b64(png(400, 600))}</binary>
    <binary id="pag1" content-type="image/png">${b64(png(400, 600))}</binary>
  </data>
</ACBF>`;
  const dir = tmp();
  writeFileSync(join(dir, 'solo.acbf'), doc);
  const imp = await importPath(join(dir, 'solo.acbf'));
  const out = join(dir, 'solo.cbz');
  await writeCbzFile(out, imp.manifest, imp.files, imp.extra);
  await imp.close();
  assert.deepEqual(imp.manifest.pages.map((p) => p.image), ['images/000-portada.png', 'images/001-pag1.png']);
  assert.ok(!imp.files.some((f) => f.name.endsWith('.acbf')), 'el .acbf con base64 no se duplica en el CBZ');
  assert.match(imp.warnings.join(' '), /no declara <languages>.*pt-BR/);
  assert.deepEqual(imp.manifest.translations?.map((t) => [t.id, t.lettering]), [['pt-BR', 'image']], 'alias y mayúsculas aplicados');
  assert.deepEqual(validatePackage(openCbz(out)).issues, []);
});

test('lector de XML: entidades, CDATA, comentarios, espacios de nombres y errores', () => {
  const el = parseXml(`<?xml version="1.0"?><!DOCTYPE x [<!ENTITY bomba "aaaaaaaaaa">]>
    <a:raiz xmlns:a="urn:x" a:attr='v &amp; w'><!-- c --><b>uno &lt;dos&gt; &#233; &#x263A;</b><c><![CDATA[<no> & etiqueta]]></c><d/>&bomba;</a:raiz>`);
  assert.equal(el.name, 'raiz');
  assert.equal(el.attrs.attr, 'v & w');
  assert.equal(textOf(el.children.find((c) => typeof c !== 'string' && c.name === 'b') as any), 'uno <dos> é ☺');
  assert.equal(textOf(el.children.find((c) => typeof c !== 'string' && c.name === 'c') as any), '<no> & etiqueta');
  assert.ok(textOf(el).includes('&bomba;'), 'las entidades del documento no se expanden');
  assert.throws(() => parseXml('<a><b></a>'), XmlError);
  assert.throws(() => parseXml('<a x=1/>'), XmlError);
  assert.throws(() => parseXml('<a>'), XmlError);
});
