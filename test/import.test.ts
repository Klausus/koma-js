// Importador: carpeta, CBZ y CBR sin koma.json → CBZ Koma. Cada resultado se valida con el
// validador de referencia de la especificación (vendor/koma/validator), con imágenes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { importImages, openKoma, parseBookmark, ZipReader, bytesSource, writeCbzBytes } from '../src/index.ts';
import { extractRar, importPath, writeCbzFile } from '../src/node.ts';

const run = promisify(execFile);
const tmp = () => mkdtempSync(join(tmpdir(), 'koma-import-'));
const FIXTURES = new URL('./fixtures/', import.meta.url).pathname;

function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

/** Valida un CBZ con el validador de referencia y devuelve las reglas que fallan (errores y avisos). */
function validate(path: string) {
  const r = validatePackage(openCbz(path));
  return { valid: r.valid, rules: [...new Set(r.issues.map((i) => `${i.level}:${i.rule}`))].sort(), issues: r.issues };
}

test('carpeta de manga: orden natural, dobles páginas, rtl y metadatos desde ComicInfo.xml', async () => {
  const dir = join(tmp(), 'Tomo 3');
  mkdirSync(join(dir, '__MACOSX'), { recursive: true });
  writeFileSync(join(dir, '2.png'), png(1000, 1500));
  writeFileSync(join(dir, '10.png'), png(1000, 1500));
  writeFileSync(join(dir, '1.png'), png(1000, 1500));
  writeFileSync(join(dir, '3-4.png'), png(2000, 1500)); // doble página
  writeFileSync(join(dir, '.DS_Store'), 'basura');
  writeFileSync(join(dir, '__MACOSX', '._1.png'), 'basura');
  writeFileSync(join(dir, 'ComicInfo.xml'), '<ComicInfo><Series>夜の灯台</Series><Volume>3</Volume><Manga>YesAndRightToLeft</Manga><LanguageISO>ja</LanguageISO></ComicInfo>');

  const imp = await importPath(dir);
  const out = join(dir, '..', 'Tomo 3.cbz');
  await writeCbzFile(out, imp.manifest, imp.files);
  await imp.close();

  const book = await openKoma(new Uint8Array((await import('node:fs')).readFileSync(out)));
  assert.equal(book.isKoma, true);
  assert.deepEqual(book.pages.map((p) => p.image), ['1.png', '2.png', '3-4.png', '10.png']);
  assert.deepEqual(book.pages.map((p) => !!p.spread), [false, false, true, false]);
  assert.equal(book.metadata.readingDirection, 'rtl');
  assert.deepEqual(book.metadata.unit, { type: 'volume', number: '3' });
  assert.deepEqual(book.metadata.seriesTitle, { ja: '夜の灯台' });
  assert.deepEqual(book.translations.map((t) => [t.id, t.lettering]), [['ja', 'image']]);
  assert.ok(!book.files().some((f) => f.includes('__MACOSX') || f.endsWith('.DS_Store')), 'sin basura de sistema');
  assert.deepEqual(imp.warnings, []);

  const v = validate(out);
  assert.equal(v.valid, true, JSON.stringify(v.issues));
  assert.deepEqual(v.rules, [], JSON.stringify(v.issues));
});

test('CBZ de cómic sin koma.json: ltr explícito, idioma con alias y salida que valida', async () => {
  const dir = tmp();
  const input = join(dir, 'Número 12.cbz');
  writeFileSync(input, zipSync({ 'paginas/01.jpg.png': png(800, 1200), 'paginas/02.png': png(800, 1200), 'creditos.txt': strToU8('Autor X') }));
  const imp = await importPath(input, { readingDirection: 'ltr', lang: 'es-la', unit: { type: 'issue', number: '12' }, title: 'El número doce' });
  const out = join(dir, 'Número 12.koma.cbz');
  await writeCbzFile(out, imp.manifest, imp.files);
  await imp.close();

  const m = imp.manifest;
  assert.equal(m.metadata?.readingDirection, 'ltr');
  assert.deepEqual(m.metadata?.title, { 'es-419': 'El número doce' });
  assert.deepEqual(m.translations, [{ id: 'es-419', lang: 'es-419', lettering: 'image' }]);
  const v = validate(out);
  assert.deepEqual(v.rules, [], JSON.stringify(v.issues));
  // creditos.txt se conserva
  const zip = await ZipReader.open(bytesSource((await import('node:fs')).readFileSync(out)));
  assert.ok(zip.has('creditos.txt'));
});

test('el CBZ escrito tiene koma.json primero e imágenes sin recomprimir (spec §2.1)', async () => {
  const files = [{ name: '001.png', read: async () => png(10, 20) }, { name: 'notas.txt', read: async () => strToU8('x'.repeat(500)) }];
  const { manifest } = await importImages(files, { readingDirection: 'ltr' });
  const bytes = await writeCbzBytes(manifest, files);
  const zip = await ZipReader.open(bytesSource(bytes));
  assert.deepEqual(zip.names(), ['koma.json', 'ComicInfo.xml', '001.png', 'notas.txt']);
  assert.equal(zip.entry('001.png')!.method, 0, 'imagen sin recomprimir');
  assert.equal(zip.entry('notas.txt')!.method, 8, 'texto comprimido');
});

test('rechaza lo que ya es Koma y lo que no tiene páginas, y avisa de imágenes rotas', async () => {
  await assert.rejects(importImages([{ name: 'koma.json', read: async () => strToU8('{}') }]), /ya es un archivo Koma/);
  await assert.rejects(importImages([{ name: 'leeme.txt', read: async () => strToU8('x') }]), /No hay imágenes/);
  const r = await importImages([
    { name: '1.png', read: async () => png(10, 10) },
    { name: '2.jpg', read: async () => strToU8('no soy un jpeg') },
    { name: '3.avif', read: async () => strToU8('avif') },
  ]);
  assert.deepEqual(r.manifest.pages.map((p) => p.image), ['1.png']);
  assert.match(r.warnings.join(' '), /2\.jpg» no es una imagen válida/);
  assert.match(r.warnings.join(' '), /3\.avif».*formato no admitido/);
  assert.match(r.warnings.join(' '), /se asume de izquierda a derecha/);
});

test('CBR (RAR4 y RAR5): se extrae, y sin imágenes avisa de que no hay páginas', async () => {
  for (const [fixture, expected] of [['rar4.cbr', 'test.txt'], ['rar5.cbr', 'helloworld.txt']]) {
    const dir = tmp();
    const tool = await extractRar(join(FIXTURES, fixture), dir);
    assert.ok(existsSync(join(dir, expected)), `${fixture} extraído con ${tool}: ${readdirSync(dir)}`);
    await assert.rejects(importPath(join(FIXTURES, fixture)), /No hay imágenes/);
  }
});

test('línea de comandos: koma import y koma info', async () => {
  const dir = join(tmp(), 'Mi webcómic');
  mkdirSync(dir);
  for (const n of ['01', '02', '03']) writeFileSync(join(dir, `${n}.png`), png(900, 1300));
  const cli = new URL('../src/cli.ts', import.meta.url).pathname;
  const imp = await run(process.execPath, [cli, 'import', dir, '--rtl', '--lang', 'jp', '--chapter', '7']);
  assert.match(imp.stdout, /3 páginas, lectura de derecha a izquierda/);
  const out = `${dir}.cbz`;
  assert.deepEqual(validate(out).rules, []);
  const info = await run(process.execPath, [cli, 'info', out, '--json']);
  const data = JSON.parse(info.stdout);
  assert.equal(data.koma, '0.1');
  assert.deepEqual(data.unit, { type: 'chapter', number: '7' });
  assert.deepEqual(data.translations.map((t: { id: string }) => t.id), ['ja'], 'el alias jp → ja se aplica');
  await assert.rejects(run(process.execPath, [cli, 'import', dir]), /ya existe/);
});

test('marcadores de ComicInfo.xml: reconoce capítulos, episodios y extras', () => {
  const cases: [string, { type: string; number?: string }][] = [
    ['Capítulo 12', { type: 'chapter', number: '12' }],
    ['Chapter 12.5: La tormenta', { type: 'chapter', number: '12.5' }],
    ['Ch. 7', { type: 'chapter', number: '7' }],
    ['Cap 3,5', { type: 'chapter', number: '3.5' }],
    ['Episodio 4', { type: 'episode', number: '4' }],
    ['Ep. 10', { type: 'episode', number: '10' }],
    ['第13話 帰り道', { type: 'chapter', number: '13' }],
    ['Extra: entrevista', { type: 'extra' }],
    ['Portada', { type: 'cover' }],
    ['Prólogo', { type: 'other' }],
    ['Capítulo 01', { type: 'chapter', number: '1' }],
    ['Chapter 012.50', { type: 'chapter', number: '12.5' }],
    ['第013話', { type: 'chapter', number: '13' }],
  ];
  for (const [text, expected] of cases) assert.deepEqual(parseBookmark(text), expected, text);
});

test('índice desde los marcadores de ComicInfo.xml, DoublePage y páginas Deleted', async () => {
  const dir = join(tmp(), 'Tomo 4');
  mkdirSync(dir);
  for (let n = 1; n <= 8; n++) writeFileSync(join(dir, `${String(n).padStart(2, '0')}.png`), png(1000, 1500));
  writeFileSync(join(dir, 'ComicInfo.xml'), `<?xml version="1.0"?>
<ComicInfo><Manga>YesAndRightToLeft</Manga><LanguageISO>es</LanguageISO>
  <Pages>
    <Page Image="0" Type="FrontCover" />
    <Page Image="1" Bookmark="Capítulo 12" />
    <Page Image="2" Type="Deleted" />
    <Page Image="3" Bookmark="Chapter 12.5" />
    <Page Image="5" Bookmark="第13話" />
    <Page Image="6" DoublePage="true" />
    <Page Image="7" Bookmark="Extra: entrevista" />
    <Page Image="20" Bookmark="No existe" />
  </Pages>
</ComicInfo>`);
  const imp = await importPath(dir);
  const out = `${dir}.cbz`;
  await writeCbzFile(out, imp.manifest, imp.files);
  await imp.close();

  assert.deepEqual(imp.manifest.contents?.map((c) => [c.id, c.type, c.number, c.start, c.end]), [
    ['cover', 'cover', undefined, 'p1', 'p1'],
    ['ch-12', 'chapter', '12', 'p2', 'p3'],
    ['ch-12.5', 'chapter', '12.5', 'p4', 'p5'],
    ['ch-13', 'chapter', '13', 'p6', 'p7'],
    ['s4', 'extra', undefined, 'p8', 'p8'],
  ]);
  assert.deepEqual(imp.manifest.contents?.[1].title, { es: 'Capítulo 12' });
  assert.equal(imp.manifest.pages[6].spread, true, 'DoublePage="true" aunque la imagen no sea apaisada');
  assert.equal(imp.manifest.pages.length, 8, 'la página Deleted se conserva');
  assert.match(imp.warnings.join(' '), /Deleted; se conserva/);
  assert.match(imp.warnings.join(' '), /Image="20"> no corresponde/);
  const v = validate(out);
  assert.deepEqual(v.rules, [], JSON.stringify(v.issues));
});

test('números de capítulo repetidos: ids únicos', async () => {
  const files = Array.from({ length: 3 }, (_, k) => ({ name: `${k + 1}.png`, read: async () => png(10, 15) }));
  const ci = '<ComicInfo><Pages><Page Image="0" Bookmark="Capítulo 5"/><Page Image="1" Bookmark="Capítulo 5"/><Page Image="2" Bookmark="Otro"/></Pages></ComicInfo>';
  const r = await importImages([...files, { name: 'ComicInfo.xml', read: async () => strToU8(ci) }], { readingDirection: 'ltr' });
  assert.deepEqual(r.manifest.contents?.map((c) => c.id), ['ch-5', 'ch-5-2', 's3']);
});

test('un fichero grande comprimido se escribe y se lee con el CRC correcto', async () => {
  // Texto pseudoaleatorio de ~1,5 MB: obliga a fflate a emitir la salida comprimida en varios trozos.
  const big = strToU8(Array.from({ length: 60_000 }, (_, k) => `línea ${k} ${(k * 2654435761) % 1000003}`).join('\n'));
  const files = [{ name: '001.png', read: async () => png(10, 10) }, { name: 'Fonts/fuente.ttf', read: async () => big }];
  const { manifest } = await importImages(files, { readingDirection: 'ltr' });
  const bytes = await writeCbzBytes(manifest, files);
  const zip = await ZipReader.open(bytesSource(bytes));
  assert.equal(zip.entry('Fonts/fuente.ttf')!.method, 8);
  assert.deepEqual(await zip.read('Fonts/fuente.ttf'), big); // comprueba también el CRC
  const { unzipSync } = await import('fflate');
  assert.deepEqual(unzipSync(bytes)['Fonts/fuente.ttf'], big);
});

test('ZIP escrito: legible por nuestro lector, por fflate y por unzip del sistema, también en ZIP64', async () => {
  const files = [
    { name: '001.png', read: async () => png(30, 40) },
    { name: 'carpeta/ñandú.txt', read: async () => strToU8('texto con tilde y eñe '.repeat(200)) },
  ];
  const { manifest } = await importImages(files, { readingDirection: 'ltr' });
  const { unzipSync } = await import('fflate');
  for (const forceZip64 of [false, true]) {
    const bytes = await writeCbzBytes(manifest, files, [{ name: 'koma/es.json', data: { a: 1 } }], { forceZip64 });
    const zip = await ZipReader.open(bytesSource(bytes));
    assert.deepEqual(zip.names(), ['koma.json', 'koma/es.json', 'ComicInfo.xml', '001.png', 'carpeta/ñandú.txt']);
    assert.equal(new TextDecoder().decode(await zip.read('carpeta/ñandú.txt')), 'texto con tilde y eñe '.repeat(200));
    assert.deepEqual(Object.keys(unzipSync(bytes)).sort(), ['001.png', 'ComicInfo.xml', 'carpeta/ñandú.txt', 'koma.json', 'koma/es.json']);
    const path = join(tmp(), `zip64-${forceZip64}.cbz`);
    writeFileSync(path, bytes);
    const t = await run('unzip', ['-tq', path]);
    assert.match(t.stdout, /No errors detected/, `unzip -t (ZIP64: ${forceZip64})`);
  }
});

test('regresión: la fuente que corrompía la compresión en streaming de fflate se escribe bien', async () => {
  // Con fflate 0.8.3, Zip + ZipDeflate (nivel ≥ 6) corrompía este fichero ("invalid distance").
  const font = new Uint8Array(readFileSync(join(FIXTURES, 'CaveatBrush-Regular.ttf')));
  const files = [{ name: '001.png', read: async () => png(10, 10) }, { name: 'Fonts/CaveatBrush-Regular.ttf', read: async () => font }];
  const { manifest } = await importImages(files, { readingDirection: 'ltr' });
  const bytes = await writeCbzBytes(manifest, files);
  const { unzipSync } = await import('fflate');
  assert.deepEqual(unzipSync(bytes)['Fonts/CaveatBrush-Regular.ttf'], font);
  assert.deepEqual(await (await ZipReader.open(bytesSource(bytes))).read('Fonts/CaveatBrush-Regular.ttf'), font);
});

test('dobles páginas: el doble de ancho que una página normal, y nunca en obras apaisadas', async () => {
  const { markSpreads } = await import('../src/index.ts');
  const page = (id: string, width: number, height: number) => ({ id, image: `${id}.png`, width, height } as { id: string; image: string; width: number; height: number; spread?: boolean });
  const book = [page('a', 1000, 1500), page('b', 1000, 1500), page('c', 2000, 1500), page('d', 1100, 1000), page('e', 1000, 1500)];
  markSpreads(book);
  assert.deepEqual(book.map((p) => !!p.spread), [false, false, true, false, false], 'una página algo apaisada (1,1:1) no es doble');
  const slides = [page('a', 1920, 1080), page('b', 1920, 1080), page('c', 1000, 1500)];
  markSpreads(slides);
  assert.ok(slides.every((p) => !p.spread), 'obra apaisada: ninguna doble');
  // Tiras verticales muy altas en el mismo libro: una portada vertical no es una doble página.
  const strips = [page('cover', 717, 1127), page('a', 720, 3300), page('b', 720, 3550), page('c', 720, 4692)];
  markSpreads(strips);
  assert.ok(strips.every((p) => !p.spread), 'una página vertical nunca es doble');
});
