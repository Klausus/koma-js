// Importador PDF → Koma: cómics distribuidos en PDF cuyas páginas son imágenes. Cada página que es
// una sola imagen a página completa se extrae SIN recomprimir (JPEG tal cual; imágenes sin pérdida
// como PNG, reutilizando sus datos comprimidos cuando ya son compatibles). Las demás (varias
// imágenes, dibujo vectorial, JPEG 2000, JBIG2...) se renderizan si quien llama aporta un `render`
// (en Node, un programa del sistema); si no, se avisa. Universal: navegador y Node.
import { unzlibSync, zlibSync } from 'fflate';
import { ImportError, markSpreads, parseBookmark, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { imageInfo } from './imagesize.ts';
import { canonicalLang } from './lang.ts';
import {
  coverage, dictOf, filtersOf, applyFilters, imageBox, isName, isStream, outlineTargets, pageContent, pdfText,
  PdfDocument, PdfError, type DrawnImage, type PdfObj, type PdfPage, type PdfStream,
} from './pdf.ts';
import type { RandomAccessSource } from './sources.ts';
import type { ContentsEntry, Manifest, Page, TranslationRef } from './types.ts';
import { crc32 } from './zip.ts';

export interface PdfImportOptions extends ImportOptions {
  /**
   * Renderiza una página entera (índice desde 0) a PNG o JPEG con `dpi` puntos por pulgada. Se usa
   * para las páginas que no son una sola imagen. En Node lo aporta importPath (pdftoppm, mutool...).
   */
  render?: (pageIndex: number, dpi: number) => Promise<Uint8Array | undefined>;
  /** Convierte una imagen en un formato que no es de página (JPEG 2000) a PNG. */
  convert?: (bytes: Uint8Array, ext: string) => Promise<Uint8Array | undefined>;
}

interface Extracted { ext: string; width: number; height: number; read: () => Promise<Uint8Array> }

// --- PNG ---------------------------------------------------------------------------------------

function pngFile(width: number, height: number, colorType: number, bitDepth: number, zlibData: Uint8Array, palette?: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([bitDepth, colorType, 0, 0, 0], 8);
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  parts.push(chunk('IDAT', zlibData), chunk('IEND', new Uint8Array()));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Filas de muestras sin filtrar → datos IDAT (filtro 0 en cada fila). */
function idatFromRows(samples: Uint8Array, rowLen: number, height: number): Uint8Array {
  const raw = new Uint8Array(height * (rowLen + 1));
  for (let y = 0; y < height; y++) raw.set(samples.subarray(y * rowLen, (y + 1) * rowLen), y * (rowLen + 1) + 1);
  return zlibSync(raw, { level: 6 });
}

// --- Espacios de color -------------------------------------------------------------------------

interface ColorInfo { kind: 'gray' | 'rgb' | 'cmyk' | 'indexed'; channels: number; palette?: Uint8Array }

async function colorInfo(doc: PdfDocument, csObj: PdfObj, depth = 0): Promise<ColorInfo | undefined> {
  const cs = await doc.get(csObj);
  const byName = (n: string): ColorInfo | undefined =>
    ['DeviceGray', 'CalGray', 'G'].includes(n) ? { kind: 'gray', channels: 1 }
      : ['DeviceRGB', 'CalRGB', 'RGB'].includes(n) ? { kind: 'rgb', channels: 3 }
        : ['DeviceCMYK', 'CMYK'].includes(n) ? { kind: 'cmyk', channels: 4 } : undefined;
  if (isName(cs)) return byName(cs.v);
  if (!Array.isArray(cs) || !isName(cs[0]) || depth > 4) return undefined;
  const family = cs[0].v;
  if (family === 'CalGray' || family === 'CalRGB') return byName(family);
  if (family === 'ICCBased') {
    const s = await doc.get(cs[1]);
    const n = Number(dictOf(s)?.N);
    return n === 1 ? { kind: 'gray', channels: 1 } : n === 3 ? { kind: 'rgb', channels: 3 } : n === 4 ? { kind: 'cmyk', channels: 4 } : undefined;
  }
  if (family === 'Indexed' || family === 'I') {
    const base = await colorInfo(doc, cs[1] ?? null, depth + 1);
    const hival = Number(await doc.get(cs[2] ?? null));
    const lookupObj = await doc.get(cs[3] ?? null);
    const lookup = isStream(lookupObj) ? await doc.streamBytes(lookupObj) : (lookupObj as { v?: Uint8Array })?.v;
    if (!base || base.kind === 'indexed' || !lookup || !(hival >= 0)) return undefined;
    const n = Math.min(256, hival + 1);
    const palette = new Uint8Array(n * 3);
    for (let k = 0; k < n; k++) {
      const c = lookup.subarray(k * base.channels, (k + 1) * base.channels);
      const [r, g, b] = base.kind === 'gray' ? [c[0], c[0], c[0]] : base.kind === 'rgb' ? [c[0], c[1], c[2]] : cmykToRgb(c[0], c[1], c[2], c[3]);
      palette.set([r ?? 0, g ?? 0, b ?? 0], k * 3);
    }
    return { kind: 'indexed', channels: 1, palette };
  }
  return undefined;
}

const cmykToRgb = (c: number, m: number, y: number, k: number): [number, number, number] =>
  [255 - Math.min(255, c + k), 255 - Math.min(255, m + k), 255 - Math.min(255, y + k)];

// --- Extracción de una imagen -------------------------------------------------------------------

/**
 * Prepara la extracción de la imagen de una página. Devuelve undefined si el formato necesita
 * conversión o renderizado (`reason` explica por qué).
 */
async function extractImage(doc: PdfDocument, s: PdfStream, notes: Set<string>): Promise<Extracted | { reason: string; raw?: () => Promise<Uint8Array>; ext?: string }> {
  const d: Record<string, PdfObj> = {};
  for (const [k, v] of Object.entries(s.d)) d[k] = await doc.get(v);
  if (Array.isArray(d.DecodeParms)) d.DecodeParms = await Promise.all((d.DecodeParms as PdfObj[]).map((x) => doc.get(x)));
  const filters = filtersOf(d);
  const last = filters[filters.length - 1]?.name;
  const width = Number(d.Width ?? d.W), height = Number(d.Height ?? d.H);
  if (!(width > 0 && height > 0)) return { reason: 'imagen sin tamaño' };
  if (d.SMask || d.Mask) notes.add('transparencia');
  const decode = Array.isArray(d.Decode) ? (d.Decode as number[]).map(Number) : undefined;
  const inverted = !!decode && decode[0] > decode[1];

  if (last === 'DCTDecode' || last === 'DCT') {
    const pre = filters.slice(0, -1);
    const read = async () => applyFilters(await doc.rawStream(s), pre);
    // Tamaño desde la cabecera JPEG (más fiable que /Width /Height).
    const head = pre.length ? await read() : await doc.src.read(s.start, Math.min(256 * 1024, await doc.streamLength(s)));
    const info = imageInfo(head);
    if (!info || info.mediaType !== 'image/jpeg') return { reason: 'JPEG dañado' };
    if (inverted) notes.add('JPEG con /Decode invertido');
    const cs = await colorInfo(doc, d.ColorSpace ?? null);
    if (cs?.kind === 'cmyk') notes.add('JPEG en CMYK');
    return { ext: 'jpg', width: info.width, height: info.height, read };
  }
  if (last === 'JPXDecode') return { reason: 'JPEG 2000', ext: 'jp2', raw: async () => applyFilters(await doc.rawStream(s), filters.slice(0, -1)) };
  if (last === 'JBIG2Decode') return { reason: 'JBIG2' };
  if (last === 'CCITTFaxDecode' || last === 'CCF') return { reason: 'CCITT' };

  // Muestras sin comprimir con formato de imagen: PNG.
  const mask = d.ImageMask === true;
  const bpc = mask ? 1 : Number(d.BitsPerComponent ?? d.BPC ?? 8);
  const cs = mask ? { kind: 'gray' as const, channels: 1 } : await colorInfo(doc, d.ColorSpace ?? d.CS ?? null);
  if (!cs) return { reason: 'espacio de color no admitido' };
  if (![1, 2, 4, 8, 16].includes(bpc) || (cs.kind === 'indexed' && bpc === 16)) return { reason: `${bpc} bits por componente` };
  // Una máscara (ImageMask) pinta con 0 y deja ver el fondo con 1: equivale a gris de 1 bit (0 = negro).
  const pngColor = cs.kind === 'indexed' ? 3 : cs.kind === 'gray' ? 0 : 2;
  const channels = cs.kind === 'cmyk' ? 4 : cs.channels;
  const rowLen = Math.ceil((width * channels * bpc) / 8);
  const pngBpc = cs.kind === 'cmyk' ? 8 : bpc;
  if (cs.kind === 'cmyk' && bpc !== 8) return { reason: 'CMYK que no es de 8 bits' };
  if (cs.kind === 'rgb' && bpc < 8) return { reason: 'RGB de menos de 8 bits' };

  // Atajo: un solo FlateDecode con predictor PNG y parámetros coincidentes → los datos comprimidos
  // ya son un IDAT válido. Se comprueba descomprimiendo antes de darlo por bueno.
  const only = filters.length === 1 && (filters[0].name === 'FlateDecode' || filters[0].name === 'Fl') ? filters[0].parms : undefined;
  if (only && Number(only.Predictor ?? 1) >= 10 && Number(only.Colors ?? 1) === channels && Number(only.BitsPerComponent ?? 8) === bpc
    && Number(only.Columns ?? 1) === width && cs.kind !== 'cmyk' && !inverted) {
    const raw = await doc.rawStream(s);
    let ok = false;
    try { ok = unzlibSync(raw).length >= height * (rowLen + 1); } catch { ok = false; }
    if (ok) return { ext: 'png', width, height, read: async () => pngFile(width, height, pngColor, bpc, await doc.rawStream(s), cs.palette) };
  }
  const read = async () => {
    let samples = applyFilters(await doc.rawStream(s), filters);
    if (samples.length < rowLen * height) {
      const full = new Uint8Array(rowLen * height);
      full.set(samples.subarray(0, full.length));
      samples = full;
    }
    if (cs.kind === 'cmyk') {
      const rgb = new Uint8Array(width * height * 3);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const i = y * rowLen + x * 4;
        const c = inverted ? [255 - samples[i], 255 - samples[i + 1], 255 - samples[i + 2], 255 - samples[i + 3]] : [samples[i], samples[i + 1], samples[i + 2], samples[i + 3]];
        rgb.set(cmykToRgb(c[0], c[1], c[2], c[3]), (y * width + x) * 3);
      }
      return pngFile(width, height, 2, 8, idatFromRows(rgb, width * 3, height));
    }
    if (inverted && cs.kind !== 'indexed') samples = samples.map((v) => 255 - v);
    return pngFile(width, height, pngColor, pngBpc, idatFromRows(samples.subarray(0, rowLen * height), rowLen, height), cs.palette);
  };
  if (cs.kind === 'cmyk') notes.add('imagen CMYK convertida a RGB');
  return { ext: 'png', width, height, read };
}

// --- Importador ---------------------------------------------------------------------------------

const EXT_BY_TYPE: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

/** Importa un PDF de páginas-imagen como CBZ Koma. */
export async function importPdf(src: RandomAccessSource, opts: PdfImportOptions = {}): Promise<ImportResult> {
  const warnings: string[] = [];
  let doc: PdfDocument;
  try {
    doc = await PdfDocument.open(src);
  } catch (e) {
    throw new ImportError(e instanceof PdfError ? e.message : `PDF ilegible: ${(e as Error).message}`);
  }
  if (doc.rebuilt) warnings.push('El índice interno del PDF estaba dañado: se ha reconstruido recorriendo el fichero.');
  const pdfPages = await doc.pages();
  if (!pdfPages.length) throw new ImportError('El PDF no tiene páginas.');

  // 1. Qué es cada página.
  type Plan = { kind: 'image'; ex: Extracted; drawn: DrawnImage; rotated: boolean; over: boolean } | { kind: 'other'; reason: string; fallback?: Extracted; convert?: { raw: () => Promise<Uint8Array>; ext: string } };
  const plans: Plan[] = [];
  const notes = new Set<string>();
  for (const page of pdfPages) {
    let content;
    try { content = await pageContent(doc, page); } catch { plans.push({ kind: 'other', reason: 'contenido ilegible' }); continue; }
    const covering = content.images
      .map((im) => ({ im, cov: coverage(imageBox(im.ctm), page.mediaBox) }))
      .sort((a, b) => b.cov - a.cov);
    const main = covering[0];
    const others = covering.slice(1).filter((c) => c.cov > 0.02);
    // Una sola imagen y nada más: es la página del cómic, aunque el PDF la centre en una hoja de otra
    // proporción (los márgenes son relleno). Lo pintado antes cuenta solo si la imagen no lo tapa y no
    // es un simple fondo (una operación).
    const hiddenBefore = !main || main.cov >= 0.98 || content.paintBefore <= 1;
    if (!main || others.length || !hiddenBefore) {
      const why = !content.images.length ? 'sin imágenes (texto o dibujo vectorial)' : others.length ? 'varias imágenes' : 'texto o dibujo además de la imagen';
      let fallback: Extracted | undefined;
      if (main) { const ex = await extractImage(doc, main.im.stream, notes); if ('read' in ex) fallback = ex; }
      plans.push({ kind: 'other', reason: why, fallback });
      continue;
    }
    const ex = await extractImage(doc, main.im.stream, notes);
    if (!('read' in ex)) {
      plans.push({ kind: 'other', reason: ex.reason, convert: ex.raw && ex.ext ? { raw: ex.raw, ext: ex.ext } : undefined });
      continue;
    }
    const [a, b, c, dd] = main.im.ctm;
    const upright = Math.abs(b) < 1e-6 * Math.abs(a) && Math.abs(c) < 1e-6 * Math.abs(dd) && a > 0 && dd > 0;
    plans.push({ kind: 'image', ex, drawn: main.im, rotated: page.rotate !== 0 || !upright, over: content.paintAfterLastImage > 0 });
  }

  // 2. Resolución para renderizar: la que da a las páginas el ancho típico de las imágenes del PDF.
  const widths = plans.flatMap((p) => (p.kind === 'image' ? [p.ex.width] : [])).sort((x, y) => x - y);
  const typicalWidth = widths[Math.floor(widths.length / 2)] ?? 1600;
  const dpiFor = (page: PdfPage) => Math.round(Math.min(600, Math.max(72, (typicalWidth / Math.max(1, page.mediaBox[2] - page.mediaBox[0])) * 72)));

  // 3. Ficheros de página.
  const pad = Math.max(3, String(pdfPages.length).length);
  const pages: Page[] = [];
  const files: InputFile[] = [];
  const rendered: number[] = [], skipped: number[] = [], approximate: number[] = [], rotated: number[] = [], overlaid: number[] = [], converted: number[] = [];
  const pageIndex = new Map<number, number>(); // nº de objeto de página PDF → índice Koma
  const add = (k: number, ext: string, width: number, height: number, read: () => Promise<Uint8Array>) => {
    const name = `${String(k + 1).padStart(pad, '0')}.${ext}`;
    const ref = pdfPages[k].ref;
    if (ref) pageIndex.set(ref.n, pages.length);
    pages.push({ id: `p${pages.length + 1}`, image: name, width, height });
    files.push({ name, read });
  };
  for (const [k, plan] of plans.entries()) {
    const page = pdfPages[k];
    if (plan.kind === 'image' && !((plan.rotated || plan.over) && opts.render)) {
      if (plan.rotated) rotated.push(k + 1);
      if (plan.over) overlaid.push(k + 1);
      add(k, plan.ex.ext, plan.ex.width, plan.ex.height, plan.ex.read);
      continue;
    }
    // JPEG 2000 y similares: conversión de la imagen (sin renderizar la página).
    if (plan.kind === 'other' && plan.convert && opts.convert) {
      const png = await opts.convert(await plan.convert.raw(), plan.convert.ext);
      const info = png ? imageInfo(png) : undefined;
      if (png && info) { converted.push(k + 1); add(k, EXT_BY_TYPE[info.mediaType] ?? 'png', info.width, info.height, async () => png); continue; }
    }
    // Renderizar la página entera.
    const img = opts.render ? await opts.render(k, dpiFor(page)).catch(() => undefined) : undefined;
    const info = img ? imageInfo(img) : undefined;
    if (img && info && EXT_BY_TYPE[info.mediaType]) {
      rendered.push(k + 1);
      add(k, EXT_BY_TYPE[info.mediaType], info.width, info.height, async () => img);
      continue;
    }
    if (plan.kind === 'image') {
      if (plan.rotated) rotated.push(k + 1);
      if (plan.over) overlaid.push(k + 1);
      add(k, plan.ex.ext, plan.ex.width, plan.ex.height, plan.ex.read);
      continue;
    }
    if (plan.fallback) { approximate.push(k + 1); add(k, plan.fallback.ext, plan.fallback.width, plan.fallback.height, plan.fallback.read); continue; }
    skipped.push(k + 1);
  }
  if (!pages.length) throw new ImportError('Ninguna página del PDF es una imagen que se pueda extraer, y no hay ningún programa para renderizarlas (pdftoppm, mutool o Ghostscript).');

  const list = (ns: number[]) => (ns.length > 8 ? `${ns.slice(0, 8).join(', ')}…` : ns.join(', '));
  const reasons = (ns: number[]) => [...new Set(ns.map((n) => (plans[n - 1] as { reason?: string }).reason).filter(Boolean))].join(', ');
  if (rendered.length) warnings.push(`${rendered.length} página(s) renderizadas porque no son una sola imagen limpia (${reasons(rendered) || 'giradas o con contenido encima'}): ${list(rendered)}.`);
  if (converted.length) warnings.push(`${converted.length} página(s) en JPEG 2000 convertidas a PNG (sin pérdida, pero ocupan más): ${list(converted)}.`);
  if (approximate.length) warnings.push(`${approximate.length} página(s) que no son una sola imagen (${reasons(approximate)}) se importan con su imagen principal, porque no hay ningún programa para renderizarlas (pdftoppm, mutool o Ghostscript): ${list(approximate)}.`);
  if (skipped.length) warnings.push(`${skipped.length} página(s) sin imagen que extraer (${reasons(skipped)}) se omiten, porque no hay ningún programa para renderizarlas (pdftoppm, mutool o Ghostscript): ${list(skipped)}.`);
  if (rotated.length) warnings.push(`${rotated.length} página(s) giradas o volteadas en el PDF se importan con la imagen sin girar (no hay ningún programa para renderizarlas): ${list(rotated)}.`);
  if (overlaid.length) warnings.push(`${overlaid.length} página(s) con texto o dibujo encima de la imagen, que se pierde (no hay ningún programa para renderizarlas): ${list(overlaid)}.`);
  for (const n of notes) warnings.push(`Aviso de imagen: ${n} (se conserva tal cual).`);

  // 4. Metadatos e índice.
  const catalog = dictOf(await doc.get(doc.trailer.Root));
  const info = dictOf(await doc.get(doc.trailer.Info));
  const prefs = dictOf(await doc.get(catalog?.ViewerPreferences));
  let readingDirection = opts.readingDirection;
  if (!readingDirection) {
    if (isName(await doc.get(prefs?.Direction ?? null), 'R2L')) readingDirection = 'rtl';
    else if (opts.defaultReadingDirection) readingDirection = opts.defaultReadingDirection;
    else {
      readingDirection = 'ltr';
      warnings.push('El PDF no indica la dirección de lectura (/ViewerPreferences /Direction): se asume de izquierda a derecha. Para manga, usa --rtl.');
    }
  }
  const lang = opts.lang ? canonicalLang(opts.lang) : 'und';
  const title = opts.title ?? pdfText(await doc.get(info?.Title ?? null))?.trim();
  if (opts.detectSpreads !== false) markSpreads(pages);

  const contents: ContentsEntry[] = [];
  let outlines: { title: string; page: number; depth: number }[] = [];
  try { outlines = await outlineTargets(doc, pageIndex); } catch { warnings.push('Los marcadores del PDF no se pueden leer; no se crea índice.'); }
  const leaves = outlines.filter((o, i) => !(outlines[i + 1] && outlines[i + 1].depth > o.depth));
  if (leaves.length < outlines.length) warnings.push('Los marcadores del PDF tienen varios niveles: Koma 0.1 no anida el índice y solo se conservan los finales.');
  const starts = leaves.filter((l, i) => i === 0 || l.page > leaves.slice(0, i).reduce((m, x) => Math.max(m, x.page), -1));
  if (starts.length < leaves.length) warnings.push(`${leaves.length - starts.length} marcador(es) que no siguen el orden de las páginas se omiten (S10).`);
  const ids = new Set(pages.map((p) => p.id));
  const uniqueId = (s: string) => { let id = s; for (let n = 2; ids.has(id); n++) id = `${s}-${n}`; ids.add(id); return id; };
  starts.forEach((l, n) => {
    const end = n + 1 < starts.length ? starts[n + 1].page - 1 : pages.length - 1;
    const { type, number } = parseBookmark(l.title);
    const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
    contents.push({
      id: uniqueId(type === 'cover' ? 'cover' : prefix && number ? `${prefix}-${number}` : `s${n + 1}`), type,
      ...(number ? { number } : {}), title: { [lang]: l.title }, start: pages[l.page].id, end: pages[end].id,
    });
  });

  const translations: TranslationRef[] | undefined = opts.lang ? [{ id: lang, lang, lettering: 'image' }] : undefined;
  const manifest: Manifest = {
    koma: '0.1',
    ...(opts.id ? { id: opts.id } : {}),
    metadata: {
      ...(title ? { title: { [lang]: title } } : {}),
      ...(opts.series || opts.seriesId ? { series: { ...(opts.seriesId ? { id: opts.seriesId } : {}), ...(opts.series ? { title: { [lang]: opts.series } } : {}) } } : {}),
      ...(opts.unit ? { unit: opts.unit } : {}),
      readingDirection,
      layout: 'paged',
    },
    ...(contents.length ? { contents } : {}),
    ...(translations ? { translations } : {}),
    pages,
  };
  return { manifest, files, warnings };
}
