// Espacio de trabajo en Node: un cómic abierto para editarlo en memoria (viñetas, regiones de texto,
// transcripción, traducciones y mapas de profundidad) y guardarlo como CBZ Koma. Lo usan `koma ocr`,
// `koma depth` y el servidor MCP (`koma mcp`). Abre un CBZ Koma con sus datos, o cualquier entrada que
// sepa importar koma-js.
import { existsSync } from 'node:fs';
import { readFile, rename, rm, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { depthKey, depthResourceName } from './depth.ts';
import type { DepthEngine } from './depth-node.ts';
import { bytesSource } from './sources.ts';
import { ZipReader } from './zip.ts';
import { analyseBubbles, type DetectedBubble } from './bubbles.ts';
import { bbox, contains } from './geometry.ts';
import { canonicalLang } from './lang.ts';
import { findWebpEncoder, importPath, nodeDecoder, nodeEncoder, openInput, writeCbzFile } from './node.ts';
import { encodePng, isGray } from './png.ts';
import { encodeJpeg, jpegInfo, type JpegInfo } from './jpeg.ts';
import { composeTramo, planRecut, type RecutTramo, type StripCut } from './recut.ts';
import type { ImageFormat } from './transform.ts';
import { detectPanels, orderPanels } from './panels.ts';
import type { Pixels } from './pixels.ts';
import type { InputFile } from './import.ts';
import type { Manifest, Page, Panel, Shape, TextRegion, TranslationFile, TranslationRef } from './types.ts';
import { assignPanels, StripDetector } from './webtoon.ts';
import type { OcrEngine } from './ocr-node.ts';
import type { TextDetEngine } from './textdet-node.ts';
import { detectTextRegions } from './textdet.ts';
import type { Lexicon } from './ocr/correct.ts';
import { reviewTexts, wordsOf } from './ocr/lexicon.ts';

export interface Workspace {
  /** De dónde se abrió. */
  path: string;
  manifest: Manifest;
  /** Ficheros que van al CBZ además de koma.json y las traducciones (imágenes, ComicInfo.xml, koma.pack…). */
  files: InputFile[];
  /** Ficheros de traducción por id de traducción. */
  translations: Record<string, TranslationFile>;
  /** Avisos al abrir (importación). */
  warnings: string[];
  /** Ya era un cómic Koma. */
  isKoma: boolean;
  /** Recursos de las extensiones (`koma.pack`, spec §2.5): los mapas de profundidad, por nombre. */
  pack: Record<string, Uint8Array>;
  /** Viñetas y textos con los que se calculó el mapa de cada página (id de página → depthKey). */
  depthKeys: Record<string, string>;
  close(): Promise<void>;
}

const json = async (f: InputFile) => JSON.parse(new TextDecoder().decode(await f.read()));

/** Abre un cómic para editarlo: un CBZ Koma con sus datos o, si no, lo importa (carpeta, CBZ, CBR, PDF, EPUB…). */
export async function openWorkspace(path: string, opts: { rtl?: boolean; lang?: string } = {}): Promise<Workspace> {
  const isDir = (await stat(path)).isDirectory();
  if (isDir || /\.(cbz|zip)$/i.test(path)) {
    const input = await openInput(path);
    const kj = input.files.find((f) => f.name === 'koma.json');
    if (kj) {
      const manifest = await json(kj) as Manifest;
      const translations: Record<string, TranslationFile> = {};
      const hrefs = new Set<string>();
      for (const ref of manifest.translations ?? []) {
        const f = ref.href ? input.files.find((x) => x.name === ref.href) : undefined;
        if (!f) continue;
        translations[ref.id] = { ...(await json(f)), id: ref.id, lang: ref.lang };
        hrefs.add(ref.href!);
      }
      const warnings: string[] = [];
      const pack = await readPacks(path, input.files.find((f) => f.name === 'koma.pack'), warnings);
      const depthKeys: Record<string, string> = {};
      // Los mapas que ya traía el cómic se dan por buenos con las viñetas que tiene.
      for (const pg of manifest.pages) {
        if (pg.depth && !pack[pg.depth]) { warnings.push(`Falta el mapa de profundidad de la página ${pg.id} (${pg.depth}); se quita.`); delete pg.depth; }
        if (pg.depth) depthKeys[pg.id] = depthKey(pg);
      }
      const ws: Workspace = { path, manifest, translations, warnings, isKoma: true, close: input.close, pack, depthKeys,
        files: input.files.filter((f) => f !== kj && !hrefs.has(f.name) && f.name !== 'koma.pack') };
      syncDepthExtension(ws);
      return ws;
    }
    await input.close();
  }
  const imp = await importPath(path, { ...(opts.rtl !== undefined ? { defaultReadingDirection: opts.rtl ? 'rtl' : 'ltr' } : {}), ...(opts.lang ? { lang: opts.lang } : {}) });
  const translations: Record<string, TranslationFile> = {};
  for (const e of imp.extra ?? []) {
    const ref = imp.manifest.translations?.find((r) => r.href === e.name);
    if (ref) translations[ref.id] = e.data as TranslationFile;
  }
  return { path, manifest: imp.manifest, files: imp.files, translations, warnings: imp.warnings, isKoma: false, close: imp.close, pack: {}, depthKeys: {} };
}

/** Recursos de `koma.pack`: los del externo (`<nombre>.koma.pack`, spec §2.5) y los del interno. */
async function readPacks(path: string, inner: InputFile | undefined, warnings: string[]): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const load = async (bytes: Uint8Array, what: string) => {
    try {
      const zip = await ZipReader.open(bytesSource(bytes));
      for (const name of zip.names()) if (!name.endsWith('/') && !(name in out)) out[name] = await zip.read(name);
    } catch (e) { warnings.push(`${what} no es un ZIP válido (${(e as Error).message}); se ignora.`); }
  };
  const sidecar = /\.cbz$/i.test(path) ? path.replace(/\.cbz$/i, '.koma.pack') : undefined;
  if (sidecar && existsSync(sidecar)) await load(new Uint8Array(await readFile(sidecar)), 'El koma.pack externo');
  if (inner) await load(await inner.read(), 'koma.pack');
  return out;
}

/** Lo que se escribe junto a koma.json: un fichero por traducción que lo tenga. */
export function workspaceExtras(ws: Workspace) {
  return (ws.manifest.translations ?? []).filter((r) => r.href && ws.translations[r.id]).map((r) => ({ name: r.href!, data: ws.translations[r.id] }));
}

/** Lo que va en `koma.pack`: los mapas en uso y los recursos de otras extensiones. */
export function packEntries(ws: Workspace) {
  const used = new Set(ws.manifest.pages.map((p) => p.depth).filter(Boolean));
  return Object.entries(ws.pack).filter(([name]) => used.has(name) || !name.startsWith('depth/')).map(([name, data]) => ({ name, data }));
}

/**
 * Guarda el cómic como CBZ Koma (koma.json, traducciones, ComicInfo.xml coherente, imágenes tal cual y
 * `koma.pack` con los mapas de profundidad).
 */
export async function saveWorkspace(ws: Workspace, out: string) {
  // A un temporal y después se renombra: las imágenes se leen del CBZ abierto mientras se escribe, y la
  // salida puede ser ese mismo archivo.
  const tmp = `${out}.${process.pid}-${Date.now()}.part`;
  try {
    await writeCbzFile(tmp, ws.manifest, ws.files, workspaceExtras(ws), { pack: packEntries(ws) });
    await rename(tmp, out);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

// --- Páginas ---------------------------------------------------------------------------------------

const pixelCache = new WeakMap<Workspace, Map<number, Pixels>>();
/** Píxeles de una página (se guardan las dos últimas). */
export async function pagePixels(ws: Workspace, i: number): Promise<Pixels> {
  let cache = pixelCache.get(ws);
  if (!cache) { cache = new Map(); pixelCache.set(ws, cache); }
  const hit = cache.get(i);
  if (hit) { cache.delete(i); cache.set(i, hit); return hit; }
  const page = ws.manifest.pages[i];
  if (!page) throw new Error(`No hay página ${i + 1}.`);
  const f = ws.files.find((x) => x.name === page.image);
  if (!f) throw new Error(`Falta la imagen de la página ${i + 1} (${page.image}).`);
  const px = await nodeDecoder(await f.read(), page.image);
  if (!px) throw new Error(`No se ha podido decodificar la imagen de la página ${i + 1} (${page.image}).`);
  cache.set(i, px);
  while (cache.size > 2) cache.delete(cache.keys().next().value!);
  return px;
}

const dir = (ws: Workspace) => (ws.manifest.metadata?.readingDirection === 'rtl' ? 'rtl' : 'ltr');
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Ids usados en el documento (páginas, viñetas, textos, índice). */
function usedIds(ws: Workspace) {
  return new Set([...ws.manifest.pages.flatMap((p) => [p.id, ...(p.panels ?? []).map((v) => v.id), ...(p.texts ?? []).map((t) => t.id)]), ...(ws.manifest.contents ?? []).map((c) => c.id)]);
}
/** Id libre en una página: `<página>-v<n>` (viñeta) o `<página>-t<n>` (texto). */
export function newId(ws: Workspace, page: number, tag: 'v' | 't', reserved?: Set<string>) {
  const used = usedIds(ws), pid = ws.manifest.pages[page].id;
  let n = 1;
  while (used.has(`${pid}-${tag}${n}`) || reserved?.has(`${pid}-${tag}${n}`)) n++;
  return `${pid}-${tag}${n}`;
}

/** Redondea las coordenadas a 4 decimales (S17). */
export function roundShape(s: Shape): Shape {
  if (s.type === 'rect') return { type: 'rect', x: r4(s.x), y: r4(s.y), w: r4(s.w), h: r4(s.h) };
  if (s.type === 'ellipse') return { type: 'ellipse', cx: r4(s.cx), cy: r4(s.cy), rx: r4(s.rx), ry: r4(s.ry) };
  return { type: 'polygon', points: s.points.map(([x, y]) => [r4(x), r4(y)] as [number, number]) };
}

/** Viñeta de una página que contiene un punto (la más pequeña, si hay varias). */
export function panelAt(ws: Workspace, page: number, x: number, y: number): Panel | undefined {
  const area = (s: Shape) => { const b = bbox(s); return b.w * b.h; };
  return [...(ws.manifest.pages[page].panels ?? [])].filter((v) => contains(v.shape, x, y)).sort((a, b) => area(a.shape) - area(b.shape))[0];
}

const centerOf = (s: Shape): [number, number] => { const b = bbox(s); return [b.x + b.w / 2, b.y + b.h / 2]; };

/** Ordena los textos de una página: por su viñeta y, dentro de cada una, según el sentido de lectura. */
export function orderTexts(ws: Workspace, page: number) {
  const pg = ws.manifest.pages[page];
  if (!pg.texts?.length) return;
  const panels = pg.panels ?? [];
  const groups = new Map<string, TextRegion[]>();
  for (const t of pg.texts) {
    const key = t.panel && panels.some((v) => v.id === t.panel) ? t.panel : '';
    groups.set(key, [...(groups.get(key) ?? []), t]);
  }
  pg.texts = [...panels.map((v) => v.id), ''].flatMap((k) => {
    const g = groups.get(k) ?? [];
    const shapes = g.map((t) => t.shape);
    return orderPanels(shapes, dir(ws), 0.01).map((sh) => g[shapes.indexOf(sh)]);
  });
}

/** Une cada texto a la viñeta que contiene su centro. */
export function linkTexts(ws: Workspace, page: number) {
  for (const t of ws.manifest.pages[page].texts ?? []) {
    const [x, y] = centerOf(t.shape);
    const v = panelAt(ws, page, x, y);
    if (v) t.panel = v.id; else delete t.panel;
  }
}

// --- Detección -------------------------------------------------------------------------------------

/** Detecta las viñetas de unas páginas (las sustituye). En tira vertical, la tira entera de una vez. */
export async function detectPanelsIn(ws: Workspace, pages = ws.manifest.pages.map((_, i) => i), onPage?: (i: number) => void) {
  const m = ws.manifest;
  if (m.metadata?.layout === 'scrolled') {
    const det = new StripDetector();
    for (const [i] of m.pages.entries()) { det.addSlice(await pagePixels(ws, i)); onPage?.(i); }
    const { panels, starts, heights } = det.finish();
    for (const p of m.pages) delete p.panels;
    const warnings: string[] = [];
    assignPanels(m.pages, panels, starts, heights, warnings);
    m.pages.forEach((_, i) => linkTexts(ws, i));
    return { pages: m.pages.length, panels: m.pages.reduce((n, p) => n + (p.panels?.length ?? 0), 0), warnings };
  }
  let total = 0;
  for (const i of pages) {
    const shapes = detectPanels(await pagePixels(ws, i), dir(ws));
    const pg = m.pages[i];
    pg.panels = shapes.map((shape, k) => ({ id: `${pg.id}-v${k + 1}`, shape: roundShape(shape) }));
    if (!pg.panels.length) delete pg.panels;
    // Los ids nuevos pueden coincidir con otros: se renumeran si hace falta.
    const used = new Set([...m.pages.filter((_, j) => j !== i).flatMap((p) => [...(p.panels ?? []), ...(p.texts ?? [])].map((x) => x.id)), ...(pg.texts ?? []).map((t) => t.id)]);
    for (const v of pg.panels ?? []) if (used.has(v.id)) v.id = newId(ws, i, 'v');
    linkTexts(ws, i);
    total += pg.panels?.length ?? 0;
    onPage?.(i);
  }
  return { pages: pages.length, panels: total, warnings: [] as string[] };
}

/** Detecta bocadillos y cartelas y añade los que no se solapan con un texto ya marcado. */
/**
 * Detecta bocadillos, cartelas y demás texto en esas páginas y añade los que no estaban. Con `det` (el
 * modelo de detección de texto, textDetEngine) se encuentran también el texto claro sobre fondo oscuro,
 * el suelto sobre el dibujo y las onomatopeyas, y se descartan los «bocadillos» sin texto (caras); con
 * `ocr`, además, las regiones nuevas dudosas se comprueban leyéndolas. Sin `det`, solo los bocadillos
 * claros con contorno (detector clásico).
 */
export async function detectTextsIn(ws: Workspace, pages = ws.manifest.pages.map((_, i) => i), onPage?: (i: number) => void, opts: { det?: Pick<TextDetEngine, 'run'>; ocr?: Pick<OcrEngine, 'read'>; letterHeight?: number } = {}) {
  // La altura de letra del rotulado pasa de una página a la siguiente (y de una llamada a otra, si se da).
  let letterHeight = opts.letterHeight, added = 0;
  for (const i of pages) {
    const px = await pagePixels(ws, i);
    const r = analyseBubbles(px, letterHeight ? { letterHeight } : {});
    if (r.letterHeight) letterHeight = r.letterHeight;
    const found = opts.det
      ? await detectTextRegions(px, opts.det.run, { bubbles: r.bubbles, ...(opts.ocr ? { verify: async (shape: Shape) => !!(await opts.ocr!.read(px, shape)).text } : {}) })
      : r.bubbles;
    added += addBubbles(ws, i, found);
    onPage?.(i);
  }
  return { pages: pages.length, added, letterHeight };
}

function addBubbles(ws: Workspace, page: number, found: DetectedBubble[]) {
  const pg = ws.manifest.pages[page];
  const existing = (pg.texts ?? []).map((t) => bbox(t.shape));
  let n = 0;
  for (const b of found) {
    const nb = bbox(b.shape);
    const overlaps = existing.some((e) => {
      const ix = Math.max(0, Math.min(e.x + e.w, nb.x + nb.w) - Math.max(e.x, nb.x)), iy = Math.max(0, Math.min(e.y + e.h, nb.y + nb.h) - Math.max(e.y, nb.y));
      const small = Math.min(e.w * e.h, nb.w * nb.h);
      return small > 0 && (ix * iy) / small > 0.3;
    });
    if (overlaps) continue;
    (pg.texts ??= []).push({ id: newId(ws, page, 't'), kind: b.kind, shape: roundShape(b.shape) });
    existing.push(nb);
    n++;
  }
  if (n) { linkTexts(ws, page); orderTexts(ws, page); }
  return n;
}

// --- Traducciones ----------------------------------------------------------------------------------

/** Id libre para una traducción (el idioma y, si ya existe, con un número). */
function trId(ws: Workspace, lang: string) {
  const used = new Set((ws.manifest.translations ?? []).map((r) => r.id));
  let id = lang, n = 2;
  while (used.has(id)) id = `${lang}-${n++}`;
  return id;
}
function hrefFor(ws: Workspace, id: string) {
  const used = new Set((ws.manifest.translations ?? []).map((r) => r.href).filter(Boolean));
  let href = `koma/${id}.json`, n = 2;
  while (used.has(href)) href = `koma/${id}-${n++}.json`;
  return href;
}

/** Añade una traducción con su fichero. `image`: el texto rotulado en las imágenes (la transcripción). */
export function addTranslation(ws: Workspace, o: { lang: string; label?: string; lettering?: 'text' | 'image'; source?: TranslationFile['source'] }): TranslationRef {
  const lang = canonicalLang(o.lang);
  const lettering = o.lettering ?? 'text';
  if (lettering === 'image' && ws.manifest.translations?.some((r) => r.lettering === 'image')) throw new Error('Ya hay una transcripción del texto de las imágenes (solo puede haber una: S4).');
  const id = trId(ws, lang);
  const ref: TranslationRef = { id, lang, lettering, ...(o.label ? { label: o.label } : {}), href: hrefFor(ws, id) };
  (ws.manifest.translations ??= []).push(ref);
  ws.translations[id] = { koma: ws.manifest.koma ?? '0.1', id, lang, ...(o.label ? { label: o.label } : {}), source: o.source ?? { type: lettering === 'image' ? 'original' : 'human' }, texts: {} };
  return ref;
}

/** La transcripción (texto de las imágenes): la que hay o una nueva en ese idioma. */
export function transcription(ws: Workspace, lang?: string): TranslationRef {
  const ref = ws.manifest.translations?.find((r) => r.lettering === 'image');
  if (ref) {
    if (!ws.translations[ref.id]) {
      ref.href ??= hrefFor(ws, ref.id);
      ws.translations[ref.id] = { koma: ws.manifest.koma ?? '0.1', id: ref.id, lang: ref.lang, source: { type: 'original' }, texts: {} };
    }
    return ref;
  }
  if (!lang) throw new Error('No se sabe en qué idioma está el texto de las imágenes: indícalo.');
  return addTranslation(ws, { lang, lettering: 'image' });
}

/** Regiones de texto del cómic, con su página. */
export function allTexts(ws: Workspace) {
  return ws.manifest.pages.flatMap((p, page) => (p.texts ?? []).map((t) => ({ page, t })));
}

/**
 * Lee con OCR el texto de las regiones (las que aún no tienen transcripción, salvo `force`) y lo
 * escribe en la transcripción. Devuelve lo leído, con su seguridad (0–1).
 */
export async function ocrTexts(ws: Workspace, engine: OcrEngine, opts: { pages?: number[]; regions?: string[]; force?: boolean; lexicon?: Lexicon; onPage?: (i: number, done: number) => void } = {}) {
  const ref = transcription(ws, engine.lang);
  const file = ws.translations[ref.id];
  const results: OcrResult[] = [];
  const pages = opts.pages ?? ws.manifest.pages.map((_, i) => i);
  for (const page of pages) {
    const todo = (ws.manifest.pages[page].texts ?? []).filter((t) => (!opts.regions || opts.regions.includes(t.id)) && (opts.force || !file.texts[t.id]));
    if (!todo.length) continue;
    const px = await pagePixels(ws, page);
    for (const t of todo) {
      const r = await engine.read(px, t.shape, ref.lang);
      if (r.text) file.texts[t.id] = r.text;
      results.push({ id: t.id, page, text: r.text, confidence: Math.round(r.confidence * 100) / 100 });
    }
    opts.onPage?.(page, results.length);
  }
  if (results.some((r) => r.text) && !file.source?.tool) file.source = { ...(file.source ?? { type: 'original' }), tool: engine.tool };
  // Revisión con diccionario de lo leído: valen también las palabras de lo que ya estaba transcrito.
  if (opts.lexicon) {
    const read = Object.fromEntries(results.filter((r) => r.text).map((r) => [r.id, r.text]));
    const before = Object.entries(file.texts).filter(([id]) => !(id in read)).map(([, t]) => t);
    const review = reviewTexts(read, opts.lexicon, wordsOf(before));
    for (const r of results) {
      const v = review[r.id];
      if (!v) continue;
      if (v.fixes.length) { r.text = v.text; file.texts[r.id] = v.text; r.fixes = v.fixes; }
      if (v.unknown.length) r.unknown = v.unknown;
    }
  }
  return results;
}

export interface OcrResult {
  id: string; page: number; text: string; confidence: number;
  /** Correcciones del diccionario («OLTIMO» → «ÚLTIMO»). */
  fixes?: { from: string; to: string }[];
  /** Palabras que no están en el diccionario: hay que mirarlas. */
  unknown?: string[];
}

/**
 * Revisa con diccionario los textos de una traducción (la transcripción, por defecto): devuelve las
 * correcciones claras y las palabras desconocidas de cada región; con `apply`, aplica las correcciones.
 */
export function reviewTranslation(ws: Workspace, trId: string, lexicon: Lexicon, opts: { pages?: number[]; apply?: boolean } = {}) {
  const file = ws.translations[trId];
  if (!file) throw new Error(`No hay traducción «${trId}».`);
  const ids = new Set(allTexts(ws).filter((x) => !opts.pages || opts.pages.includes(x.page)).map((x) => x.t.id));
  const texts = Object.fromEntries(Object.entries(file.texts).filter(([id]) => ids.has(id)));
  const others = Object.entries(file.texts).filter(([id]) => !ids.has(id)).map(([, t]) => t);
  const review = reviewTexts(texts, lexicon, wordsOf(others));
  const out: { id: string; page: number; text: string; fixed?: string; fixes: { from: string; to: string }[]; unknown: string[] }[] = [];
  const pageOf = new Map(allTexts(ws).map((x) => [x.t.id, x.page]));
  for (const [id, v] of Object.entries(review)) {
    if (!v.fixes.length && !v.unknown.length) continue;
    out.push({ id, page: pageOf.get(id) ?? 0, text: texts[id], ...(v.fixes.length ? { fixed: v.text } : {}), fixes: v.fixes, unknown: v.unknown });
    if (opts.apply && v.fixes.length) file.texts[id] = v.text;
  }
  return out;
}

// --- Tira vertical: volver a cortar los tramos (D34) -------------------------------------------------

export interface RecutStripResult {
  /** Los cortes eran ya esos: no cambia nada. */
  unchanged: boolean;
  before: number;
  after: number;
  /** Tramos compuestos de nuevo y tramos que conservan su imagen tal cual. */
  made: number;
  kept: number;
  /** Bytes de las imágenes nuevas y de las originales a las que sustituyen. */
  madeBytes: number;
  replacedBytes: number;
  /** Viñetas y textos que cruzan un corte (desbordan, §6.5.1). */
  crossing: number;
  /** Textos que dejan de apuntar a su viñeta, porque ahora empiezan en otro tramo. */
  unlinked: string[];
}

const FORMAT_OF: Record<string, ImageFormat> = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', webp: 'webp' };
const EXT_OF: Record<ImageFormat, string> = { png: 'png', jpeg: 'jpg', webp: 'webp' };

/**
 * Vuelve a cortar la tira vertical por esos cortes (`planRecut`): compone las imágenes de los tramos
 * que cambian y conserva tal cual las de los que no. Los tramos nuevos van, por defecto, en el formato del
 * tramo original del que salen (WebP solo si hay un codificador en el sistema, y si no, JPEG), o en PNG
 * (sin pérdida) con `format: 'png'`. En JPEG, sin `quality`, con las tablas de cuantización y el
 * submuestreo del original: la misma calidad y casi el mismo tamaño. En WebP, `quality` o 90. Viñetas, textos y traducciones conservan sus
 * ids; las páginas y sus imágenes se renumeran. Los mapas de profundidad de los tramos que cambian se quitan.
 */
export async function recutStrip(ws: Workspace, cuts: StripCut[], o: { format?: 'png' | 'same'; quality?: number; onTramo?: (done: number, total: number) => void } = {}): Promise<RecutStripResult> {
  const m = ws.manifest;
  if (m.metadata?.layout !== 'scrolled') throw new Error('Solo se puede volver a cortar una tira vertical (webtoon, layout "scrolled").');
  const fileOf = (k: number) => {
    const f = ws.files.find((x) => x.name === m.pages[k].image);
    if (!f) throw new Error(`Falta la imagen del tramo ${k + 1} (${m.pages[k].image}).`);
    return f;
  };
  const webp = o.format !== 'png' && !!(await findWebpEncoder());
  const formatOf = (t: RecutTramo): ImageFormat => {
    if (o.format === 'png') return 'png';
    const f = FORMAT_OF[/\.([^./]+)$/.exec(m.pages[t.pieces[0].page].image)?.[1].toLowerCase() ?? ''] ?? 'png';
    return f === 'webp' && !webp ? 'jpeg' : f;
  };
  const plan = planRecut(m, cuts, { ext: (t) => EXT_OF[formatOf(t)] });
  const before = m.pages.length;
  if (plan.unchanged) return { unchanged: true, before, after: before, made: 0, kept: before, madeBytes: 0, replacedBytes: 0, crossing: plan.crossing, unlinked: [] };

  // Los tramos nuevos, de uno en uno; de los originales, solo se guardan decodificados los que aún hacen falta.
  const todo = plan.tramos.flatMap((t, j) => (t.keep === undefined ? [j] : []));
  const decoded = new Map<number, Pixels>();
  const source = async (k: number) => {
    let px = decoded.get(k);
    if (!px) {
      px = await nodeDecoder(await fileOf(k).read(), m.pages[k].image);
      if (!px) throw new Error(`No se ha podido decodificar la imagen del tramo ${k + 1} (${m.pages[k].image}).`);
      decoded.set(k, px);
    }
    return px;
  };
  // Cabecera JPEG de cada original (tablas, submuestreo), para recomprimir con su misma calidad.
  const heads = new Map<number, JpegInfo | undefined>();
  const headOf = async (k: number) => {
    if (!heads.has(k)) {
      const f = fileOf(k);
      // Las tablas suelen ir al principio; si antes hay metadatos grandes (EXIF, ICC), se lee entero.
      let info = f.readHead ? jpegInfo(await f.readHead(1 << 16)) : undefined;
      if (!info?.luma) info = jpegInfo(await f.read());
      heads.set(k, info);
    }
    return heads.get(k);
  };
  const encode = async (px: Pixels, format: ImageFormat, t: RecutTramo) => {
    // PNG con la compresión máxima: los tramos nuevos ocupan como los originales (con la normal, un 3 % más).
    if (format === 'png') return encodePng(px, isGray(px), 9);
    if (format === 'jpeg') {
      const info = await headOf(t.pieces[0].page);
      const gray = info?.components === 1;
      if (o.quality === undefined && info?.luma) return encodeJpeg(px, { luma: info.luma, chroma: info.chroma, sampling: info.sampling, gray });
      return encodeJpeg(px, { quality: o.quality ?? info?.quality ?? 90, ...(info ? { sampling: info.sampling } : {}), gray });
    }
    return nodeEncoder(px, format, o.quality ?? 90, false);
  };
  const made = new Map<number, Uint8Array>();
  for (const [n, j] of todo.entries()) {
    const px = await composeTramo(plan, j, source);
    const format = formatOf(plan.tramos[j]);
    const bytes = await encode(px, format, plan.tramos[j]);
    if (!bytes) throw new Error(`No se ha podido codificar el tramo ${j + 1} en ${format}.`);
    made.set(j, bytes);
    const later = new Set(todo.slice(n + 1).flatMap((x) => plan.tramos[x].pieces.map((p) => p.page)));
    for (const k of decoded.keys()) if (!later.has(k)) decoded.delete(k);
    o.onTramo?.(n + 1, todo.length);
  }

  // Bytes de los originales que se sustituyen (los que no se conservan tal cual).
  const keptIdx = new Set(plan.tramos.flatMap((t) => (t.keep !== undefined ? [t.keep] : [])));
  let replacedBytes = 0;
  for (let k = 0; k < before; k++) if (!keptIdx.has(k)) replacedBytes += (await fileOf(k).read()).length;

  const images = plan.tramos.map((t, j): InputFile => {
    const name = plan.pages[j].image;
    if (t.keep !== undefined) { const f = fileOf(t.keep); return { name, read: f.read, ...(f.readHead ? { readHead: f.readHead } : {}) }; }
    const bytes = made.get(j)!;
    return { name, read: async () => bytes, readHead: async (n: number) => bytes.subarray(0, n) };
  });
  const keys: Record<string, string> = {};
  plan.tramos.forEach((t, j) => {
    const old = t.keep !== undefined ? m.pages[t.keep].id : undefined;
    if (old && ws.depthKeys[old]) keys[plan.pages[j].id] = ws.depthKeys[old];
  });
  const oldNames = new Set(m.pages.map((p) => p.image));
  ws.files = [...ws.files.filter((f) => !oldNames.has(f.name)), ...images];
  m.pages = plan.pages;
  if (plan.contents) m.contents = plan.contents;
  ws.depthKeys = keys;
  syncDepthExtension(ws);
  pixelCache.delete(ws);
  return {
    unchanged: false, before, after: plan.pages.length, made: made.size, kept: plan.pages.length - made.size,
    madeBytes: [...made.values()].reduce((a, b) => a + b.length, 0), replacedBytes, crossing: plan.crossing, unlinked: plan.unlinked,
  };
}

// --- Profundidad (extensión depth, spec §10.1) ------------------------------------------------------

/** Si la página tiene mapa y si sigue valiendo para sus viñetas y textos actuales. */
export function depthState(ws: Workspace, i: number): 'none' | 'ok' | 'stale' {
  const pg = ws.manifest.pages[i];
  if (!pg?.depth) return 'none';
  return ws.depthKeys[pg.id] === depthKey(pg) ? 'ok' : 'stale';
}

/** PNG del mapa de una página, o undefined. */
export function depthOf(ws: Workspace, i: number): Uint8Array | undefined {
  const path = ws.manifest.pages[i]?.depth;
  return path ? ws.pack[path] : undefined;
}

/** `extensions` declara depth solo si alguna página tiene mapa (S25). */
function syncDepthExtension(ws: Workspace) {
  const has = ws.manifest.pages.some((p) => p.depth);
  const list = ws.manifest.extensions ?? [];
  if (has === list.includes('depth')) return;
  const next = has ? [...list, 'depth'] : list.filter((e) => e !== 'depth');
  if (next.length) ws.manifest.extensions = next;
  else delete ws.manifest.extensions;
}

function forgetDepth(ws: Workspace, path: string | undefined, owner: Page) {
  if (path?.startsWith('depth/') && !ws.manifest.pages.some((p) => p !== owner && p.depth === path)) delete ws.pack[path];
}

/** Pone el mapa de una página (PNG gris, spec §10.1), calculado con sus viñetas y textos actuales. */
export function setDepth(ws: Workspace, i: number, png: Uint8Array, key = depthKey(ws.manifest.pages[i])) {
  const pg = ws.manifest.pages[i];
  const name = depthResourceName(pg.id, png);
  forgetDepth(ws, pg.depth, pg);
  ws.pack[name] = png;
  pg.depth = name;
  ws.depthKeys[pg.id] = key;
  syncDepthExtension(ws);
}

/** Quita el mapa de una página. */
export function clearDepth(ws: Workspace, i: number) {
  const pg = ws.manifest.pages[i];
  if (!pg?.depth) return;
  forgetDepth(ws, pg.depth, pg);
  delete pg.depth;
  delete ws.depthKeys[pg.id];
  syncDepthExtension(ws);
}

/**
 * Calcula los mapas de profundidad de las páginas (todas, por defecto) que no lo tienen o lo tienen
 * desactualizado (con `force`, todas las indicadas). Conviene hacerlo con las viñetas y los textos ya
 * revisados: cada viñeta se calcula por separado y los textos no cuentan.
 */
export async function computeDepth(ws: Workspace, engine: Pick<DepthEngine, 'estimate'>, opts: { pages?: number[]; force?: boolean; onPage?: (i: number, ms: number) => void } = {}) {
  const pages = (opts.pages ?? ws.manifest.pages.map((_, i) => i)).filter((i) => opts.force || depthState(ws, i) !== 'ok');
  const scrolled = ws.manifest.metadata?.layout === 'scrolled';
  const done: { page: number; width: number; height: number; ms: number }[] = [];
  for (const i of pages) {
    const pg = ws.manifest.pages[i];
    const t0 = performance.now();
    const key = depthKey(pg);
    const r = await engine.estimate({ image: await pagePixels(ws, i), panels: (pg.panels ?? []).map((v) => v.shape), texts: (pg.texts ?? []).map((t) => t.shape), scrolled });
    setDepth(ws, i, r.png, key);
    const ms = Math.round(performance.now() - t0);
    done.push({ page: i, width: r.width, height: r.height, ms });
    opts.onPage?.(i, ms);
  }
  return done;
}

/** Nombre sugerido para guardar: `<nombre>.koma.cbz` junto al original. */
export const suggestedOutput = (ws: Workspace) => ws.path.replace(/\/$/, '').replace(/(\.(cbz|zip|cbr|rar|pdf|epub|acbf|divina))?$/i, '') + (ws.isKoma && /\.cbz$/i.test(ws.path) ? '.cbz' : '.koma.cbz');
export const displayName = (ws: Workspace) => basename(ws.path);
