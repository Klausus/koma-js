#!/usr/bin/env node
// koma: línea de comandos de koma-js.
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { importPath, importWebtoonPath, openKomaFile, writeCbzFile } from './node.ts';
import type { Unit } from './types.ts';

const HELP = `Uso:
  koma info <archivo.cbz> [--lang <idiomas>] [--json]
  koma import <carpeta|archivo.cbz|archivo.cbr|archivo.pdf|libro.acbf|libro.divina|volumen.mokuro> [opciones]

info     Muestra qué contiene un CBZ (con o sin datos Koma): tipo, dirección de lectura,
         páginas, viñetas, regiones de texto y traducciones, y cuál se elegiría.
           --lang es-MX,en   Idiomas preferidos, en orden (por defecto, el del sistema)
           --json            Salida en JSON

import   Convierte imágenes de cómic o manga sin koma.json en un CBZ Koma.
         Acepta una carpeta de imágenes, un CBZ, un CBR o un PDF de páginas-imagen
         (CBR y PDF solo se leen: el resultado siempre es un CBZ). Las páginas van en
         orden natural de nombre; las de un PDF, en su orden.
         Si la entrada contiene un libro ACBF (.acbf) o una publicación Divina
         (manifest.json, .divina), se importan sus viñetas, textos e idiomas. Con un
         .mokuro (o un volumen con su .mokuro al lado), las regiones y el texto del OCR.
           -o, --output <f>     CBZ de salida. Por defecto: <carpeta>.cbz, <nombre>.cbz
                                para un CBR, PDF o .divina, o <nombre>.koma.cbz para un CBZ
                                o un .mokuro
           --ltr | --rtl        Dirección de lectura (si no, se toma de ComicInfo.xml
                                o se asume izquierda a derecha)
           --lang <idioma>      Idioma rotulado en las imágenes (BCP 47, p. ej. ja)
           --title <texto>      Título de la publicación
           --series <texto>     Título de la serie
           --volume <n>         Es un tomo (también --chapter, --episode, --issue)
           --no-spreads         No marcar como doble página las imágenes apaisadas
           --webtoon            Tira vertical: tramos intactos, layout "scrolled" y
                                viñetas detectadas por los huecos entre ellas
           --no-panels          Con --webtoon: no detectar viñetas
           --dry-run            Mostrar el resultado sin escribir nada
           --force              Sobrescribir el CBZ de salida si ya existe`;

// --- Argumentos ---
const argv = process.argv.slice(2);
const flags = new Map<string, string | true>();
const positional: string[] = [];
const VALUED = new Set(['--lang', '-o', '--output', '--title', '--series', '--volume', '--chapter', '--episode', '--issue']);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUED.has(a)) flags.set(a, argv[++i] ?? '');
  else if (a.startsWith('-')) flags.set(a, true);
  else positional.push(a);
}
const flag = (...names: string[]) => names.map((n) => flags.get(n)).find((v) => v !== undefined);
const [cmd, target] = positional;
if (!target || flags.has('-h') || flags.has('--help') || (cmd !== 'info' && cmd !== 'import')) {
  console.log(HELP);
  process.exit(cmd && target ? 2 : flags.has('-h') || flags.has('--help') ? 0 : 2);
}

try {
  if (cmd === 'info') await info(target);
  else await doImport(target);
} catch (e) {
  console.error(`Error: ${(e as Error).message}`);
  process.exit(1);
}

// --- koma info ---
async function info(file: string) {
  const langArg = flag('--lang');
  const prefs = typeof langArg === 'string' && langArg ? langArg.split(',') : [Intl.DateTimeFormat().resolvedOptions().locale];
  const book = await openKomaFile(file);
  try {
    const chosen = book.chooseTranslation(prefs);
    const totalTexts = book.pages.reduce((n, p) => n + p.texts.length, 0);
    const translations = await Promise.all(book.translations.map(async (t) => {
      const f = await book.translation(t.id);
      const done = f ? Object.keys(f.texts).length : 0;
      return { ...t, source: f?.source, coverage: totalTexts && f ? Math.round((100 * done) / totalTexts) : null };
    }));
    const data = {
      file,
      koma: book.isKoma ? book.manifest!.koma : null,
      title: await book.title(chosen ?? undefined),
      unit: book.metadata.unit ?? null,
      readingDirection: book.metadata.readingDirection,
      layout: book.metadata.layout,
      pages: book.pages.length,
      panels: book.pages.reduce((n, p) => n + p.panels.length, 0),
      texts: totalTexts,
      contents: book.contents.map((c) => ({ id: c.id, type: c.type, number: c.number })),
      translations,
      preferred: prefs,
      chosen,
      warnings: book.warnings,
    };
    if (flags.has('--json')) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    console.log(file);
    console.log(`  Tipo:        ${data.koma ? `Koma ${data.koma}` : 'CBZ normal (sin datos Koma)'}`);
    if (data.title) console.log(`  Título:      ${data.title}`);
    if (data.unit) console.log(`  Unidad:      ${data.unit.type}${data.unit.number ? ` ${data.unit.number}` : ''}`);
    console.log(`  Lectura:     ${data.readingDirection === 'rtl' ? 'derecha a izquierda' : 'izquierda a derecha'}, ${data.layout === 'scrolled' ? 'tira vertical' : 'por páginas'}`);
    console.log(`  Contenido:   ${data.pages} páginas, ${data.panels} viñetas, ${data.texts} regiones de texto`);
    if (data.contents.length) console.log(`  Índice:      ${data.contents.map((c) => `${c.type}${c.number ? ' ' + c.number : ''}`).join(', ')}`);
    if (translations.length) {
      console.log('  Traducciones:');
      for (const t of translations) {
        const src = t.source ? [t.source.type, t.source.by, t.source.publisher, t.source.date].filter(Boolean).join(', ') : '';
        const cov = t.coverage === null ? '  - ' : `${String(t.coverage).padStart(3)}%`;
        console.log(`    ${t.id === chosen ? '→' : ' '} ${t.id.padEnd(14)} ${t.lang.padEnd(8)} ${t.lettering === 'image' ? 'en la imagen' : 'texto       '} ${cov}  ${t.label ?? ''}${src ? `  (${src})` : ''}${t.external ? '  [externa]' : ''}`);
      }
      console.log(`  Elegida para ${prefs.join(', ')}: ${chosen ?? 'ninguna (imágenes tal cual)'}`);
    }
    for (const w of data.warnings) console.log(`  Aviso: ${w}`);
  } finally {
    await book.close();
  }
}

// --- koma import ---
async function doImport(input: string) {
  const abs = resolve(input);
  const isCbz = /\.cbz$/i.test(abs);
  const defaultOut = isCbz
    ? abs.replace(/\.cbz$/i, '.koma.cbz')
    : /\.mokuro$/i.test(abs) ? abs.replace(/\.mokuro$/i, '.koma.cbz')
    : /\.(cbr|rar|divina|pdf)$/i.test(abs) ? abs.replace(/\.(cbr|rar|divina|pdf)$/i, '.cbz')
    : /(^|[\\/])manifest\.json$/i.test(abs) ? `${dirname(abs)}.cbz` : join(dirname(abs), `${basename(abs)}.cbz`);
  const out = resolve(String(flag('-o', '--output') ?? defaultOut));
  if (out === abs) throw new Error('El CBZ de salida no puede ser el mismo que la entrada.');
  if (/\.mokuro$/i.test(abs) && ['.cbz', '.zip'].some((e) => out === abs.replace(/\.mokuro$/i, e))) throw new Error('El CBZ de salida no puede ser el volumen de Mokuro que se está leyendo.');
  if (existsSync(out) && !flags.has('--force') && !flags.has('--dry-run')) throw new Error(`«${out}» ya existe (usa --force para sobrescribirlo).`);

  let unit: Unit | undefined;
  for (const type of ['volume', 'chapter', 'episode', 'issue']) {
    const v = flag(`--${type}`);
    if (typeof v === 'string' && v) unit = { type, number: v };
  }
  const str = (v: string | true | undefined) => (typeof v === 'string' && v ? v : undefined);
  const common = {
    readingDirection: flags.has('--rtl') ? 'rtl' as const : flags.has('--ltr') ? 'ltr' as const : undefined,
    lang: str(flag('--lang')),
    title: str(flag('--title')),
    series: str(flag('--series')),
    unit,
  };
  const result = flags.has('--webtoon')
    ? await importWebtoonPath(abs, { ...common, panels: !flags.has('--no-panels') })
    : await importPath(abs, { ...common, detectSpreads: !flags.has('--no-spreads') });
  try {
    const m = result.manifest;
    const spreads = m.pages.filter((p) => p.spread).length;
    console.log(`${input} → ${flags.has('--dry-run') ? '(sin escribir) ' : ''}${out}`);
    if (m.metadata?.layout === 'scrolled') {
      const panels = m.pages.reduce((n, p) => n + (p.panels?.length ?? 0), 0);
      const overflow = m.pages.reduce((n, p) => n + (p.panels ?? []).filter((v) => v.shape.type === 'rect' && v.shape.y + v.shape.h > 1.0001).length, 0);
      console.log(`  Tira vertical: ${m.pages.length} tramos, ${panels} viñetas${overflow ? ` (${overflow} cruzan de un tramo a otro)` : ''}`);
    } else {
      console.log(`  ${m.pages.length} páginas${spreads ? ` (${spreads} dobles)` : ''}, lectura ${m.metadata?.readingDirection === 'rtl' ? 'de derecha a izquierda' : 'de izquierda a derecha'}`);
    }
    if (m.metadata?.series?.title) console.log(`  Serie: ${Object.values(m.metadata.series.title)[0]}`);
    if (m.metadata?.unit) console.log(`  Unidad: ${m.metadata.unit.type} ${m.metadata.unit.number ?? ''}`);
    for (const w of result.warnings) console.log(`  Aviso: ${w}`);
    const nPanels = m.pages.reduce((n, p) => n + (p.panels?.length ?? 0), 0);
    const nTexts = m.pages.reduce((n, p) => n + (p.texts?.length ?? 0), 0);
    const tr = (m.translations ?? []).map((t) => `${t.id} (${t.lettering === 'image' ? 'imagen' : 'texto'})`).join(', ');
    if (m.metadata?.layout !== 'scrolled' && (nPanels || nTexts)) console.log(`  ${nPanels} viñetas, ${nTexts} regiones de texto${tr ? `, traducciones: ${tr}` : ''}`);
    if (!flags.has('--dry-run')) await writeCbzFile(out, m, result.files, result.extra);
  } finally {
    await result.close();
  }
}
