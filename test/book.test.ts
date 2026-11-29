// KomaBook con los ejemplos reales de la especificación, lectura tolerante, ficheros externos,
// apertura desde disco (Node) y lectura por HTTP con Range.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { bbox, httpSource, openKoma, stripY } from '../src/index.ts';
import { openKomaFile } from '../src/node.ts';

const EXAMPLES = new URL('../vendor/koma/examples/', import.meta.url).pathname;

/** Cabecera PNG mínima de un tamaño dado (para ejemplos que no traen imágenes). */
function png(w: number, h: number) {
  const b = new Uint8Array(33);
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(b.buffer).setUint32(16, w);
  new DataView(b.buffer).setUint32(20, h);
  return b;
}

function* walk(dir: string, base = ''): Generator<string> {
  for (const n of readdirSync(join(dir, base))) {
    if (n.startsWith('.')) continue;
    const rel = base ? `${base}/${n}` : n;
    if (statSync(join(dir, rel)).isDirectory()) yield* walk(dir, rel);
    else yield rel;
  }
}

/** Empaqueta un ejemplo como CBZ (koma.json primero, imágenes sin recomprimir). Añade imágenes falsas si faltan. */
function packExample(name: string): Uint8Array {
  const dir = join(EXAMPLES, name);
  const zip: Zippable = {};
  const files = [...walk(dir)].filter((f) => f !== 'README.md').sort((a, b) => (a === 'koma.json' ? -1 : b === 'koma.json' ? 1 : a.localeCompare(b)));
  for (const f of files) zip[f] = [new Uint8Array(readFileSync(join(dir, f))), { level: /\.(jpe?g|png)$/i.test(f) ? 0 : 6 }];
  const m = JSON.parse(readFileSync(join(dir, 'koma.json'), 'utf8'));
  for (const p of m.pages) if (!existsSync(join(dir, p.image))) zip[p.image] = [png(p.width, p.height), { level: 0 }];
  return zipSync(zip);
}

test('Pepper&Carrot: páginas, viñetas, regiones y traducciones', async () => {
  const book = await openKoma(packExample('peppercarrot-ep01'));
  assert.equal(book.isKoma, true);
  assert.deepEqual(book.warnings, []);
  assert.equal(book.pages.length, 3);
  assert.deepEqual(book.pages.map((p) => p.panels.length), [3, 3, 1]);
  assert.deepEqual(book.pages.map((p) => p.texts.length), [6, 3, 1]);
  assert.deepEqual(book.translations.map((t) => [t.id, t.lettering]), [['en', 'image'], ['es', 'text'], ['fr', 'text'], ['ja', 'text']]);
  assert.equal((await book.translation('ja'))?.texts['p1-t5'], 'ざぶん');
  assert.equal(await book.title('es'), 'Episodio 1: Poción de vuelo');
  assert.equal(book.chooseTranslation(['es-MX']), 'es');
  assert.equal(book.chooseTranslation(['de']), 'en'); // sin coincidencia: la rotulada en la imagen
  const img = await book.pageImage(0);
  assert.equal(img.mediaType, 'image/jpeg');
  assert.deepEqual(await book.pageInfo(0), { width: 1200, height: 1660, mediaType: 'image/jpeg' });
});

test('Webtoon: tira vertical con desbordamiento real', async () => {
  const book = await openKoma(packExample('peppercarrot-ep01-webtoon'));
  assert.equal(book.metadata.layout, 'scrolled');
  const strip = book.strip();
  assert.equal(strip.total, 1660 * 3);
  // La viñeta de la página 3 está anclada en el tramo 7 (índice 6) y acaba en el tramo 8.
  const panel = book.pages[6].panels[0];
  const b = bbox(panel.shape, { overflow: true });
  const end = stripY(strip, 6, b.y + b.h);
  assert.ok(end > strip.starts[7] && end <= strip.total, `acaba en ${end}`);
});

test('Manga de derecha a izquierda: varias traducciones del mismo idioma', async () => {
  const book = await openKoma(packExample('manga-rtl'));
  assert.equal(book.metadata.readingDirection, 'rtl');
  assert.equal(book.metadata.unit?.type, 'volume');
  assert.equal(book.contents.length, 3);
  assert.equal(book.chooseTranslation(['es-MX']), 'es-419-faro');
  assert.equal(book.chooseTranslation(['es']), 'es-ES-2005');
  assert.equal((await book.translation('es-ES-1995'))?.source?.date, '1995-06');
});

test('CBZ normal: páginas en orden natural y dirección desde ComicInfo.xml', async () => {
  const bytes = zipSync({
    '10.jpg': png(10, 10), '9.jpg': png(10, 10), '1.jpg': png(10, 10), '__MACOSX/._1.jpg': png(1, 1), 'notas.txt': strToU8('x'),
    'ComicInfo.xml': strToU8('<ComicInfo><Title>Uno &amp; dos</Title><Manga>YesAndRightToLeft</Manga></ComicInfo>'),
  });
  const book = await openKoma(bytes);
  assert.equal(book.isKoma, false);
  assert.deepEqual(book.pages.map((p) => p.image), ['1.jpg', '9.jpg', '10.jpg']);
  assert.equal(book.metadata.readingDirection, 'rtl');
  assert.equal(await book.title(), 'Uno & dos');
});

test('Lectura tolerante: koma.json roto o de otra versión mayor → CBZ normal con aviso', async () => {
  for (const [json, re] of [['{roto', /no es JSON/], ['{"koma":"1.0","pages":[]}', /no soportada/]] as const) {
    const book = await openKoma(zipSync({ 'koma.json': strToU8(json), '001.jpg': png(10, 10) }));
    assert.equal(book.isKoma, false);
    assert.equal(book.pages.length, 1);
    assert.match(book.warnings.join(' '), re);
  }
  // Versión menor posterior: se lee, ignorando lo desconocido.
  const m = { koma: '0.7', futuro: { algo: 1 }, pages: [{ id: 'p1', image: '001.jpg', width: 10, height: 10, texts: [{ id: 't', kind: 'x-raro', shape: { type: 'rect', x: 0, y: 0, w: 1, h: 1 } }] }] };
  const book = await openKoma(zipSync({ 'koma.json': strToU8(JSON.stringify(m)), '001.jpg': png(10, 10) }));
  assert.equal(book.isKoma, true);
  assert.match(book.warnings.join(' '), /0\.7/);
  assert.equal(book.pages[0].texts[0].kind, 'other');
});

test('Ficheros externos: manifiesto con prioridad y traducción que sustituye a la interna', async () => {
  const inner = { koma: '0.1', pages: [{ id: 'p1', image: '001.jpg', width: 10, height: 10 }] };
  const outer = {
    koma: '0.1',
    translations: [{ id: 'es', lang: 'es-la', lettering: 'text', href: 'koma/es.json' }, { id: 'mal', lang: 'en', lettering: 'text', href: '../fuera.json' }],
    pages: [{ id: 'p1', image: '001.jpg', width: 10, height: 10, texts: [{ id: 't1', kind: 'speech', shape: { type: 'rect', x: 0, y: 0, w: 1, h: 1 } }] }],
  };
  const bytes = zipSync({
    'koma.json': strToU8(JSON.stringify(inner)), '001.jpg': png(10, 10),
    'koma/es.json': strToU8(JSON.stringify({ koma: '0.1', id: 'es', lang: 'es-419', texts: { t1: 'Hola' } })),
  });
  const book = await openKoma(bytes, {
    sidecarManifest: JSON.stringify(outer),
    sidecarTranslations: [JSON.stringify({ koma: '0.1', id: 'es', lang: 'ES-LA', label: 'Fan', texts: { t1: 'Quiubo' } })],
  });
  assert.equal(book.pages[0].texts.length, 1, 'manda el manifiesto externo');
  assert.deepEqual(book.translations.map((t) => [t.id, t.lang, t.external]), [['es', 'es-419', true]], 'alias aplicado y ruta insegura descartada');
  assert.equal((await book.translation('es'))?.texts.t1, 'Quiubo');
  assert.match(book.warnings.join(' '), /ruta no segura/);
  assert.match(book.warnings.join(' '), /sustituye/);
});

test('Node: abre un CBZ desde disco con sus ficheros externos', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'koma-js-'));
  writeFileSync(join(dir, 'Mi tomo.cbz'), packExample('peppercarrot-ep01'));
  writeFileSync(join(dir, 'Mi tomo.koma.pt.json'), JSON.stringify({ koma: '0.1', id: 'pt', lang: 'pt-br', texts: { 'p1-t1': '...e o toque final.' } }));
  const book = await openKomaFile(join(dir, 'Mi tomo.cbz'));
  try {
    assert.equal(book.chooseTranslation(['pt-BR']), 'pt');
    assert.equal((await book.translation('pt'))?.texts['p1-t1'], '...e o toque final.');
    assert.equal((await book.pageImage(2)).bytes.length > 1000, true);
  } finally {
    await book.close();
  }
});

test('HTTP con Range: lee el índice y una página sin descargar el archivo entero', async () => {
  const bytes = packExample('peppercarrot-ep01');
  let served = 0;
  const server = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (!m) { res.writeHead(200); res.end(bytes); served += bytes.length; return; }
    const [s, e] = [Number(m[1]), Math.min(Number(m[2]), bytes.length - 1)];
    res.writeHead(206, { 'Content-Range': `bytes ${s}-${e}/${bytes.length}`, 'Content-Length': e - s + 1 });
    res.end(bytes.subarray(s, e + 1));
    served += e - s + 1;
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as { port: number };
    const book = await openKoma(await httpSource(`http://127.0.0.1:${port}/ep01.cbz`));
    assert.equal(book.pages.length, 3);
    await book.pageInfo(1); // solo la cabecera de la imagen
    assert.ok(served < bytes.length * 0.2, `servidos ${served} de ${bytes.length} bytes`);
  } finally {
    server.close();
  }
});
