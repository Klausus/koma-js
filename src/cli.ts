#!/usr/bin/env node
// koma: línea de comandos de koma-js.
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { importPath, importWebtoonPath, openKomaFile, transformPath, writeCbzFile, type PathImport } from './node.ts';
import { CATEGORIES, GENRES, labelOf, ROLES } from './catalog.ts';
import type { ImageFormat, ImageTransform, TransformStats } from './transform.ts';
import type { Unit } from './types.ts';

const HELP = `Uso:
  koma info <archivo.cbz> [--lang <idiomas>] [--json]
  koma import <carpeta|archivo.cbz|archivo.cbr|archivo.pdf|libro.epub|libro.acbf|libro.divina|volumen.mokuro> [opciones]
  koma ocr <archivo.cbz|carpeta|…> --lang <idioma> [opciones]
  koma depth <archivo.cbz|carpeta|…> [opciones]
  koma recut <tira.cbz> [opciones]
  koma mcp

ocr      Lee con OCR (PP-OCRv5, en tu equipo) el texto de los bocadillos y lo escribe en la
         transcripción (el texto rotulado en las imágenes). Si el cómic no tiene regiones de texto,
         antes detecta los bocadillos y cartelas. El modelo del idioma se descarga la primera vez
         (8–17 MB) a la caché de koma. Necesita onnxruntime-node.
           --lang <idioma>      Idioma del texto de las imágenes (BCP 47: es, en, ja, ko, zh, ru…).
                                Si el cómic ya tiene transcripción, el suyo
           -o, --output <f>     CBZ de salida (por defecto, <nombre>.koma.cbz; si ya era Koma, el mismo
                                archivo con --force)
           --detect             Detectar bocadillos también en las páginas que ya tienen regiones
           --classic            Detectar solo bocadillos claros con contorno, sin el modelo de
                                detección de texto (por defecto se usa: encuentra también cartelas
                                oscuras, texto suelto y onomatopeyas; 4,8 MB que se descargan la
                                primera vez)
           --device <d>         Dónde detectar el texto: auto (lo más rápido en este equipo, medido la
                                primera vez), gpu o cpu
           --panels             Detectar antes las viñetas en las páginas que no tienen
           --force              Releer las regiones que ya tienen texto, y sobrescribir el CBZ de salida
           --no-dict            En español, no revisar con diccionario (por defecto se revisa con el
                                del país de la etiqueta y las palabras más usadas; unos 1,4 MB que se
                                descargan la primera vez): corrige lo claro y avisa de lo desconocido
           --json               Lo leído, en JSON

depth    Calcula los mapas de profundidad para el paralaje (extensión depth, spec §10.1) con Depth
         Anything V2 Small, en tu equipo, viñeta a viñeta y sin contar los textos: conviene tener
         antes las viñetas y los textos revisados. Solo las páginas sin mapa o con el mapa
         desactualizado (las viñetas o los textos cambiaron después). En la GPU si ONNX Runtime la
         ofrece en este sistema (WebGPU, DirectML o CUDA) y, si no o si falla, en la CPU. El modelo se
         descarga la primera vez (27 MB para la CPU, 50 MB para la GPU) a la caché de koma. Necesita
         onnxruntime-node.
           -o, --output <f>     CBZ de salida (por defecto, <nombre>.koma.cbz; si ya era Koma, el mismo
                                archivo con --force)
           --pages <lista>      Solo esas páginas (1-based: 1-5,8)
           --panels             Detectar antes las viñetas en las páginas que no tienen
           --device <d>         auto (por defecto), gpu (fp16), gpu-f32 o cpu (int8)
           --force              Recalcular también los mapas al día, y sobrescribir el CBZ de salida
           --clear              Quitar los mapas (de --pages o de todas) en lugar de calcularlos
           --json               Resultado en JSON

recut    Vuelve a cortar los tramos de una tira vertical (webtoon) entre viñetas (spec §6.5): sin
         partir viñetas ni textos y en tramos de un alto máximo. Solo se rehacen las imágenes de los
         tramos que cambian; las demás se conservan tal cual. Viñetas, textos y traducciones conservan
         sus ids; las páginas se renumeran. Los mapas de profundidad de los tramos que cambian se quitan.
         Necesita las viñetas (si no las tiene, usa --panels).
           -o, --output <f>     CBZ de salida (por defecto, <nombre>.koma.cbz; si ya era Koma, el mismo
                                archivo con --force)
           --max-height <px>    Alto máximo de un tramo (por defecto, 4 veces el ancho, hasta 8000)
           --fit                Mover solo los cortes que parten una viñeta o un texto (y cortar los
                                tramos que pasen del alto máximo), en vez de cortar la tira de nuevo
           --cuts <lista>       Cortes exactos, en píxeles de la tira desde arriba (p. ej. 5200,10400)
           --panels             Detectar antes las viñetas si la tira no tiene
           --png                Tramos nuevos en PNG (por defecto, el formato de los originales)
           --quality <1-100>    Calidad de los tramos nuevos en JPEG o WebP (por defecto, en JPEG, la
                                del original, con sus mismas tablas: casi el mismo tamaño; en WebP, 90)
           --dry-run            Solo decir qué haría, sin guardar
           --force              Sobrescribir el CBZ de salida
           --json               Resultado en JSON

mcp      Servidor MCP (por la entrada y salida estándar) para que una IA (Claude Desktop, Claude
         Code…) prepare cómics: ver páginas con las viñetas y los bocadillos marcados, detectarlos y
         corregirlos, OCR, textos, traducciones, índice, profundidad para el paralaje, validar y
         guardar.

info     Muestra qué contiene un CBZ (con o sin datos Koma): tipo, dirección de lectura,
         páginas, viñetas, regiones de texto y traducciones, y cuál se elegiría.
           --lang es-MX,en   Idiomas preferidos, en orden (por defecto, el del sistema)
           --json            Salida en JSON

import   Convierte imágenes de cómic o manga sin koma.json en un CBZ Koma.
         Acepta una carpeta de imágenes, un CBZ, un CBR, un PDF de páginas-imagen o un
         EPUB de cómic (solo se leen: el resultado siempre es un CBZ). Las páginas van en
         orden natural de nombre; las de un PDF o un EPUB, en su orden.
         Si la entrada contiene un libro ACBF (.acbf) o una publicación Divina
         (manifest.json, .divina), se importan sus viñetas, textos e idiomas. Con un
         .mokuro (o un volumen con su .mokuro al lado), las regiones y el texto del OCR.
         Con un JSON de PanelReader junto al cómic (<nombre>.json), sus viñetas.
           -o, --output <f>     CBZ de salida. Por defecto: <carpeta>.cbz, <nombre>.cbz
                                para un CBR, PDF, EPUB o .divina, o <nombre>.koma.cbz para un CBZ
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
           --force              Sobrescribir el CBZ de salida si ya existe
           --no-comicinfo       No escribir ComicInfo.xml (por defecto se escribe uno coherente
                                con koma.json, o se actualiza el que traiga el cómic)

         Imágenes (opcional; por defecto se copian tal cual, sin recomprimir):
           --preset <nombre>    tablet       JPEG 90, alto máx. 2560 px (webtoon: ancho máx. 1440)
                                movil        JPEG 80, alto máx. 2000 px (webtoon: ancho máx. 1080);
                                             también para lectores de tinta en color (alias ereader)
                                ereader-bn   como movil, en escala de grises
                                ligero       WebP 75, alto máx. 1600 px (webtoon: ancho máx. 800);
                                             sin codificador WebP, JPEG 75
                                original     no tocar las imágenes
           --format <f>         jpg, png o webp (WebP necesita cwebp, ImageMagick o ffmpeg)
           --quality <n>        Calidad de JPEG y WebP, de 1 a 100 (por defecto, 85)
           --max-height <px>    Alto máximo (nunca se amplía; no se aplica en webtoon)
           --max-width <px>     Ancho máximo (una doble página puede medir el doble)
           --gray               Escala de grises
                                Las opciones sueltas modifican el preset: --preset movil --quality 70.
                                Si el formato no cambia y no hay que reducir, se conserva la imagen
                                original cuando recomprimirla no la hace más pequeña.`;

// --- Argumentos ---
const argv = process.argv.slice(2);
const flags = new Map<string, string | true>();
const positional: string[] = [];
const VALUED = new Set(['--pages', '--device', '--lang', '-o', '--output', '--title', '--series', '--volume', '--chapter', '--episode', '--issue', '--preset', '--format', '--quality', '--max-height', '--max-width', '--cuts']);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (VALUED.has(a)) flags.set(a, argv[++i] ?? '');
  else if (a.startsWith('-')) flags.set(a, true);
  else positional.push(a);
}
const flag = (...names: string[]) => names.map((n) => flags.get(n)).find((v) => v !== undefined);
const [cmd, target] = positional;
if (cmd === 'mcp' && !flags.has('-h') && !flags.has('--help')) {
  const { serveMcp } = await import('./mcp.ts');
  await serveMcp();
} else if (!target || flags.has('-h') || flags.has('--help') || !['info', 'import', 'ocr', 'depth', 'recut'].includes(cmd)) {
  console.log(HELP);
  process.exit(cmd && target ? 2 : flags.has('-h') || flags.has('--help') ? 0 : 2);
}

try {
  if (cmd === 'mcp') { /* el servidor sigue hasta que se cierra la entrada */ }
  else if (cmd === 'info') await info(target);
  else if (cmd === 'ocr') await doOcr(target);
  else if (cmd === 'depth') await doDepth(target);
  else if (cmd === 'recut') await doRecut(target);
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
    const md = book.metadata;
    const first = (t?: Record<string, string>) => (t ? Object.values(t)[0] : undefined);
    if (md.creators.length) console.log(`  Autoría:     ${md.creators.map((c) => `${[...new Set(Object.values(c.name))].join(' / ')} (${c.roles.map((r) => labelOf(ROLES, r, 'es').toLowerCase()).join(', ')})`).join('; ')}`);
    if (md.categories.length) console.log(`  Categoría:   ${md.categories.map((c) => labelOf(CATEGORIES, c, 'es')).join(', ')}`);
    if (md.genres.length) console.log(`  Géneros:     ${md.genres.map((g) => labelOf(GENRES, g, 'es')).join(', ')}`);
    if (md.tags) console.log(`  Etiquetas:   ${[...new Set(Object.values(md.tags).flat())].join(', ')}`);
    // Sinopsis de la traducción elegida, o en su idioma, o la primera que haya.
    const chosenFile = chosen ? await book.translation(chosen) : undefined;
    const chosenLang = chosen ? book.translations.find((t) => t.id === chosen)?.lang : undefined;
    const inLang = (t?: Record<string, string>) => (t && chosenLang ? t[chosenLang] ?? t[chosenLang.split('-')[0]] : undefined);
    const syn = chosenFile?.synopsis ?? inLang(md.synopsis) ?? first(md.synopsis) ?? chosenFile?.seriesSynopsis ?? inLang(md.seriesSynopsis) ?? first(md.seriesSynopsis);
    if (syn) console.log(`  Sinopsis:    ${syn.length > 160 ? `${syn.slice(0, 157)}…` : syn}`);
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
    : /\.(cbr|rar|divina|pdf|epub|kepub)$/i.test(abs) ? abs.replace(/(\.kepub)?\.(cbr|rar|divina|pdf|epub|kepub)$/i, '.cbz')
    : /(^|[\\/])manifest\.json$/i.test(abs) ? `${dirname(abs)}.cbz`
    : /\.json$/i.test(abs) ? abs.replace(/\.json$/i, '.koma.cbz') : join(dirname(abs), `${basename(abs)}.cbz`);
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
  // Transformación opcional de las imágenes.
  const int = (name: string, min: number, max: number) => {
    const v = str(flag(name));
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} espera un número entero entre ${min} y ${max}.`);
    return n;
  };
  const fmt = str(flag('--format'))?.toLowerCase();
  if (fmt && !['jpg', 'jpeg', 'png', 'webp'].includes(fmt)) throw new Error('--format espera jpg, png o webp.');
  const imageOpts = {
    preset: str(flag('--preset')),
    format: fmt ? (fmt === 'jpg' ? 'jpeg' : fmt) as ImageFormat : undefined,
    quality: int('--quality', 1, 100),
    maxHeight: int('--max-height', 16, 100_000),
    maxWidth: int('--max-width', 16, 100_000),
    grayscale: flags.has('--gray') || flags.has('--grayscale') ? true : undefined,
  };
  const transforming = Object.values(imageOpts).some((v) => v !== undefined) && imageOpts.preset !== 'original';

  const imported = flags.has('--webtoon')
    ? await importWebtoonPath(abs, { ...common, panels: !flags.has('--no-panels') })
    : await importPath(abs, { ...common, detectSpreads: !flags.has('--no-spreads') });
  let result: PathImport & { stats?: TransformStats; effective?: ImageTransform & { preset?: string } } = imported;
  try {
    if (transforming) {
      result = await transformPath(imported, {
        ...imageOpts,
        onProgress: process.stdout.isTTY ? (done, total) => process.stdout.write(`\r  Imágenes: ${done}/${total}`) : undefined,
      });
    }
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
    if (result.effective) {
      const { preset, ...t } = result.effective;
      const parts = [t.format ? `${t.format.toUpperCase()}${t.format !== 'png' ? ` ${t.quality ?? 85}` : ''}` : 'formato original', t.maxHeight ? `alto ≤ ${t.maxHeight} px` : '', t.maxWidth ? `ancho ≤ ${t.maxWidth} px` : '', t.grayscale ? 'escala de grises' : ''].filter(Boolean);
      console.log(`  Imágenes: ${parts.join(', ')}${preset ? ` (preset ${preset})` : ''}`);
    }
    if (!flags.has('--dry-run')) {
      try {
        await writeCbzFile(out, m, result.files, result.extra, { comicInfo: !flags.has('--no-comicinfo') });
      } catch (e) {
        await rm(out, { force: true });
        throw e;
      }
      const st = result.stats;
      if (st) {
        if (process.stdout.isTTY) process.stdout.write('\r');
        const mb = (b: number) => `${(b / 1048576).toFixed(1).replace('.', ',')} MB`;
        console.log(`  Imágenes: ${st.recoded} convertidas${st.kept ? `, ${st.kept} sin cambios (ya cumplían, o recomprimirlas no las hacía más pequeñas)` : ''}; ${mb(st.bytesIn)} → ${mb(st.bytesOut)}`);
      }
    }
  } finally {
    await result.close();
  }
}

// --- koma ocr ---
async function doOcr(input: string) {
  const { loadLexicon, ocrEngine } = await import('./ocr-node.ts');
  const { detectPanelsIn, detectTextsIn, ocrTexts, openWorkspace, saveWorkspace, suggestedOutput } = await import('./workspace.ts');
  const ws = await openWorkspace(resolve(input));
  try {
    const out = resolve(String(flag('-o', '--output') ?? suggestedOutput(ws)));
    if (existsSync(out) && !flags.has('--force')) throw new Error(`Ya existe ${out}: usa --force para sobrescribirlo, o -o para otro nombre.`);
    const current = ws.manifest.translations?.find((r) => r.lettering === 'image')?.lang;
    const langArg = flag('--lang');
    const lang = typeof langArg === 'string' && langArg ? langArg : current;
    if (!lang) throw new Error('Indica el idioma del texto de las imágenes con --lang (es, en, ja, ko, zh…).');
    const pages = ws.manifest.pages;
    const quiet = flags.has('--json');
    const log = (m: string) => { if (!quiet) console.error(m); };
    if (flags.has('--panels')) {
      const todo = pages.map((p, i) => (p.panels?.length ? -1 : i)).filter((i) => i >= 0);
      if (todo.length) { const r = await detectPanelsIn(ws, todo); log(`Viñetas: ${r.panels} en ${r.pages} páginas.`); }
    }
    const engine = await ocrEngine(lang, { onDownload: log });
    const noTexts = pages.map((p, i) => (p.texts?.length ? -1 : i)).filter((i) => i >= 0);
    const detectOn = flags.has('--detect') ? pages.map((_, i) => i) : noTexts;
    if (detectOn.length) {
      let det: import('./textdet-node.ts').TextDetEngine | undefined;
      if (!flags.has('--classic')) {
        const d = String(flag('--device') ?? 'auto');
        if (!['auto', 'gpu', 'cpu'].includes(d)) throw new Error('--device: auto, gpu o cpu.');
        try {
          const { textDetEngine } = await import('./textdet-node.ts');
          det = await textDetEngine({ device: d as 'auto' | 'gpu' | 'cpu', onDownload: log, onFallback: log });
          log(`Detección de texto en ${det.backend === 'gpu' ? 'la GPU' : 'la CPU'}: ${det.why}.`);
        } catch (e) { log(`Sin el modelo de detección de texto (${(e as Error).message}): solo bocadillos claros.`); }
      }
      try {
        const r = await detectTextsIn(ws, detectOn, (i) => { if (!quiet) process.stderr.write(`\rTextos: página ${i + 1} de ${pages.length}`); }, { ...(det ? { det, ocr: engine } : {}) });
        log(`\rTextos: ${r.added} regiones nuevas en ${r.pages} páginas.          `);
      } finally { await det?.close(); }
    }
    const lexicon = flags.has('--no-dict') ? undefined : await loadLexicon(lang, { onDownload: log });
    const t0 = Date.now();
    const results = await ocrTexts(ws, engine, { force: flags.has('--force'), ...(lexicon ? { lexicon } : {}), onPage: (i, n) => { if (!quiet) process.stderr.write(`\rOCR: página ${i + 1} de ${pages.length} (${n} textos)`); } });
    await engine.close();
    const read = results.filter((r) => r.text);
    log(`\rOCR: ${read.length} de ${results.length} regiones leídas en ${((Date.now() - t0) / 1000).toFixed(1)} s${results.length - read.length ? ` (${results.length - read.length} sin texto: dibujo marcado como bocadillo, o ilegible)` : ''}.`);
    const doubtful = read.filter((r) => r.confidence < 0.8).length;
    if (doubtful) log(`  ${doubtful} con poca seguridad: conviene revisarlas.`);
    const fixed = read.filter((r) => r.fixes?.length);
    if (fixed.length) log(`  Diccionario: ${fixed.length} corregido${fixed.length === 1 ? '' : 's'} (${fixed.flatMap((r) => r.fixes!).slice(0, 6).map((f) => `${f.from} → ${f.to}`).join(', ')}${fixed.flatMap((r) => r.fixes!).length > 6 ? '…' : ''}).`);
    const unknown = [...new Set(read.flatMap((r) => r.unknown ?? []))];
    if (unknown.length) log(`  Palabras que no están en el diccionario (míralas): ${unknown.slice(0, 12).join(', ')}${unknown.length > 12 ? '…' : ''}.`);
    await saveWorkspace(ws, out);
    if (quiet) console.log(JSON.stringify({ output: out, lang, results }, null, 2));
    else console.log(`Guardado: ${out}`);
  } finally {
    await ws.close();
  }
}

/** Lista de páginas 1-based («1-5,8») a índices, dentro de [0, n). */
function parsePages(spec: string, n: number): number[] {
  const out = new Set<number>();
  for (const part of spec.split(',').map((x) => x.trim()).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error(`Páginas no válidas: «${part}» (ejemplo: 1-5,8).`);
    const a = Number(m[1]), b = Number(m[2] ?? m[1]);
    if (a < 1 || b > n || a > b) throw new Error(`Páginas fuera de rango: «${part}» (hay ${n}).`);
    for (let i = a; i <= b; i++) out.add(i - 1);
  }
  return [...out].sort((x, y) => x - y);
}

// --- koma depth ---
async function doDepth(input: string) {
  const { depthEngine } = await import('./depth-node.ts');
  const { clearDepth, computeDepth, depthState, detectPanelsIn, openWorkspace, saveWorkspace, suggestedOutput } = await import('./workspace.ts');
  const ws = await openWorkspace(resolve(input));
  try {
    const out = resolve(String(flag('-o', '--output') ?? suggestedOutput(ws)));
    if (existsSync(out) && !flags.has('--force')) throw new Error(`Ya existe ${out}: usa --force para sobrescribirlo, o -o para otro nombre.`);
    const n = ws.manifest.pages.length;
    const spec = flag('--pages');
    const pages = typeof spec === 'string' ? parsePages(spec, n) : ws.manifest.pages.map((_, i) => i);
    const quiet = flags.has('--json');
    const log = (m: string) => { if (!quiet) console.error(m); };
    if (flags.has('--clear')) {
      for (const i of pages) clearDepth(ws, i);
      log(`Mapas quitados de ${pages.length} páginas.`);
    } else {
      if (flags.has('--panels')) {
        const todo = pages.filter((i) => !ws.manifest.pages[i].panels?.length);
        if (todo.length) { const r = await detectPanelsIn(ws, todo); log(`Viñetas: ${r.panels} en ${r.pages} páginas.`); }
      }
      const without = pages.filter((i) => !ws.manifest.pages[i].panels?.length).length;
      if (without) log(`${without} página${without === 1 ? '' : 's'} sin viñetas: se calcula${without === 1 ? '' : 'n'} como una sola (usa --panels para detectarlas).`);
      const DEVICES = { auto: 'auto', gpu: 'gpu-f16', 'gpu-f16': 'gpu-f16', 'gpu-f32': 'gpu-f32', cpu: 'cpu' } as const;
      const d = String(flag('--device') ?? 'auto') as keyof typeof DEVICES;
      if (!(d in DEVICES)) throw new Error('--device: auto, gpu, gpu-f32 o cpu.');
      const engine = await depthEngine({ device: DEVICES[d], onDownload: log, onFallback: log });
      log(`Calculando en ${{ 'gpu-f16': 'la GPU (fp16)', 'gpu-f32': 'la GPU (fp32)', cpu: 'la CPU (int8)' }[engine.backend]}.`);
      const t0 = Date.now();
      let k = 0;
      const todo = pages.filter((i) => flags.has('--force') || depthState(ws, i) !== 'ok').length;
      try {
        const done = await computeDepth(ws, engine, { pages, force: flags.has('--force'), onPage: () => { if (!quiet) process.stderr.write(`\rProfundidad: ${++k} de ${todo} páginas`); } });
        log(`\rProfundidad: ${done.length} página${done.length === 1 ? '' : 's'} en ${((Date.now() - t0) / 1000).toFixed(1)} s${pages.length - done.length ? ` (${pages.length - done.length} ya estaban al día)` : ''}${done.length ? `, en ${engine.backend === 'cpu' ? 'la CPU' : 'la GPU'}` : ''}.`);
      } finally { await engine.close(); }
    }
    await saveWorkspace(ws, out);
    if (quiet) console.log(JSON.stringify({ output: out, pages: ws.manifest.pages.map((p, i) => ({ page: i + 1, id: p.id, depth: depthState(ws, i) })) }, null, 2));
    else console.log(`Guardado: ${out}`);
  } finally {
    await ws.close();
  }
}

// --- koma recut ---
async function doRecut(input: string) {
  const { autoCuts, defaultMaxHeight, fitCuts, planRecut, stripCuts } = await import('./recut.ts');
  const { detectPanelsIn, openWorkspace, recutStrip, saveWorkspace, suggestedOutput } = await import('./workspace.ts');
  const ws = await openWorkspace(resolve(input));
  try {
    const m = ws.manifest;
    if (m.metadata?.layout !== 'scrolled') throw new Error('No es una tira vertical (layout "scrolled"). Impórtala con koma import --webtoon.');
    const out = resolve(String(flag('-o', '--output') ?? suggestedOutput(ws)));
    const dry = flags.has('--dry-run');
    if (!dry && existsSync(out) && !flags.has('--force')) throw new Error(`Ya existe ${out}: usa --force para sobrescribirlo, o -o para otro nombre.`);
    const quiet = flags.has('--json');
    const log = (msg: string) => { if (!quiet) console.error(msg); };
    if (!m.pages.some((p) => p.panels?.length)) {
      if (!flags.has('--panels')) throw new Error('La tira no tiene viñetas: sin ellas no se sabe por dónde cortar. Usa --panels para detectarlas.');
      const r = await detectPanelsIn(ws);
      log(`Viñetas: ${r.panels}.`);
    }
    const mh = flag('--max-height');
    const maxHeight = typeof mh === 'string' ? Number(mh) : defaultMaxHeight(m);
    if (!(maxHeight >= 200)) throw new Error('--max-height: un alto en píxeles (200 o más).');
    const list = flag('--cuts');
    const cuts = typeof list === 'string'
      ? list.split(',').map((v) => { const y = Number(v.trim()); if (!Number.isFinite(y) || y <= 0) throw new Error(`--cuts: «${v}» no es una altura válida.`); return { y }; })
      : flags.has('--fit') ? fitCuts(m, stripCuts(m), { maxHeight }) : autoCuts(m, { maxHeight });
    const q = flag('--quality');
    const quality = typeof q === 'string' ? Number(q) : undefined;
    if (quality !== undefined && !(quality >= 1 && quality <= 100)) throw new Error('--quality: de 1 a 100.');
    if (dry) {
      const plan = planRecut(m, cuts);
      const made = plan.tramos.filter((t) => t.keep === undefined).length;
      const res = { before: m.pages.length, after: plan.pages.length, made, kept: plan.pages.length - made, crossing: plan.crossing, unlinked: plan.unlinked, cuts: cuts.map((c) => c.y), heights: plan.pages.map((p) => p.height) };
      if (quiet) console.log(JSON.stringify(res, null, 2));
      else console.log(plan.unchanged ? 'Los cortes ya son esos: no cambiaría nada.' : `De ${res.before} tramos a ${res.after}: ${made} nuevos y ${res.kept} conservados; ${res.crossing} viñetas o textos cruzarían un corte.`);
      return;
    }
    const t0 = Date.now();
    const r = await recutStrip(ws, cuts, { format: flags.has('--png') ? 'png' : 'same', ...(quality !== undefined ? { quality } : {}), onTramo: (d, n) => { if (!quiet) process.stderr.write(`\rTramos nuevos: ${d} de ${n}`); } });
    if (r.unchanged) { log('Los cortes ya son esos: no cambia nada.'); if (quiet) console.log(JSON.stringify({ output: null, ...r }, null, 2)); return; }
    log(`\rDe ${r.before} tramos a ${r.after}: ${r.made} nuevos y ${r.kept} conservados tal cual, en ${((Date.now() - t0) / 1000).toFixed(1)} s.${r.crossing ? ` ${r.crossing} viñetas o textos cruzan un corte (desbordan, spec §6.5.1).` : ''}`);
    log(`Imágenes nuevas: ${(r.madeBytes / 1e6).toFixed(1)} MB, en lugar de ${(r.replacedBytes / 1e6).toFixed(1)} MB.`);
    await saveWorkspace(ws, out);
    if (quiet) console.log(JSON.stringify({ output: out, ...r }, null, 2));
    else console.log(`Guardado: ${out}`);
  } finally {
    await ws.close();
  }
}
