// Importador: carpeta, CBZ y CBR sin koma.json → CBZ Koma. Cada resultado se valida con el
// validador de referencia de la especificación (vendor/koma/validator), con imágenes.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { strToU8, zipSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { importImages, openKoma, ZipReader, bytesSource, writeCbzBytes } from '../src/index.ts';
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
  assert.deepEqual(zip.names(), ['koma.json', '001.png', 'notas.txt']);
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
