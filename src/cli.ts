#!/usr/bin/env node
// koma: línea de comandos de koma-js. Por ahora, `koma info`.
import { openKomaFile } from './node.ts';

const HELP = `Uso: koma info <archivo.cbz> [--lang <idiomas>] [--json]

Muestra qué contiene un CBZ (con o sin datos Koma): tipo de publicación, dirección de
lectura, páginas, viñetas, regiones de texto y traducciones, y qué traducción se elegiría.

  --lang es-MX,en   Idiomas preferidos, en orden (por defecto, el del sistema)
  --json            Salida en JSON`;

const args = process.argv.slice(2);
const [cmd, file] = args.filter((a) => !a.startsWith('--') && !args[args.indexOf(a) - 1]?.startsWith('--lang'));
if (cmd !== 'info' || !file || args.includes('-h') || args.includes('--help')) {
  console.log(HELP);
  process.exit(cmd === 'info' && file ? 0 : 2);
}
const langArg = args[args.indexOf('--lang') + 1];
const prefs = args.includes('--lang') && langArg ? langArg.split(',') : [Intl.DateTimeFormat().resolvedOptions().locale];

let book;
try {
  book = await openKomaFile(file);
} catch (e) {
  console.error(`No se puede abrir «${file}»: ${(e as Error).message}`);
  process.exit(2);
}
try {
  const chosen = book.chooseTranslation(prefs);
  const translations = await Promise.all(book.translations.map(async (t) => {
    const f = await book.translation(t.id);
    const total = book.pages.reduce((n, p) => n + p.texts.length, 0);
    const done = f ? Object.keys(f.texts).length : 0;
    return { ...t, source: f?.source, coverage: total ? Math.round((100 * done) / total) : null };
  }));
  const info = {
    file,
    koma: book.isKoma ? book.manifest!.koma : null,
    title: await book.title(chosen ?? undefined),
    unit: book.metadata.unit ?? null,
    readingDirection: book.metadata.readingDirection,
    layout: book.metadata.layout,
    pages: book.pages.length,
    panels: book.pages.reduce((n, p) => n + p.panels.length, 0),
    texts: book.pages.reduce((n, p) => n + p.texts.length, 0),
    contents: book.contents.map((c) => ({ id: c.id, type: c.type, number: c.number })),
    translations,
    preferred: prefs,
    chosen,
    warnings: book.warnings,
  };
  if (args.includes('--json')) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    const dir = { ltr: 'izquierda a derecha', rtl: 'derecha a izquierda' }[info.readingDirection];
    console.log(`${info.file}`);
    console.log(`  Tipo:        ${info.koma ? `Koma ${info.koma}` : 'CBZ normal (sin datos Koma)'}`);
    if (info.title) console.log(`  Título:      ${info.title}`);
    if (info.unit) console.log(`  Unidad:      ${info.unit.type}${info.unit.number ? ` ${info.unit.number}` : ''}`);
    console.log(`  Lectura:     ${dir}, ${info.layout === 'scrolled' ? 'tira vertical' : 'por páginas'}`);
    console.log(`  Contenido:   ${info.pages} páginas, ${info.panels} viñetas, ${info.texts} regiones de texto`);
    if (info.contents.length) console.log(`  Índice:      ${info.contents.map((c) => `${c.type}${c.number ? ' ' + c.number : ''}`).join(', ')}`);
    if (translations.length) {
      console.log('  Traducciones:');
      for (const t of translations) {
        const src = t.source ? [t.source.type, t.source.by, t.source.publisher, t.source.date].filter(Boolean).join(', ') : '';
        console.log(`    ${t.id === chosen ? '→' : ' '} ${t.id.padEnd(14)} ${t.lang.padEnd(8)} ${t.lettering === 'image' ? 'en la imagen' : 'texto      '}  ${t.coverage ?? '-'}%  ${t.label ?? ''}${src ? `  (${src})` : ''}${t.external ? '  [externa]' : ''}`);
      }
      console.log(`  Elegida para ${prefs.join(', ')}: ${chosen ?? 'ninguna (imágenes tal cual)'}`);
    }
    for (const w of info.warnings) console.log(`  Aviso: ${w}`);
  }
} finally {
  await book.close();
}
