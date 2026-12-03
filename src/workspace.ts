// Espacio de trabajo en Node: un cómic abierto para editarlo en memoria (viñetas, regiones de texto,
// transcripción y traducciones) y guardarlo como CBZ Koma. Lo usan `koma ocr` y el servidor MCP
// (`koma mcp`). Abre un CBZ Koma con sus datos, o cualquier entrada que sepa importar koma-js.
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { analyseBubbles, type DetectedBubble } from './bubbles.ts';
import { bbox, contains } from './geometry.ts';
import { canonicalLang } from './lang.ts';
import { importPath, nodeDecoder, openInput, writeCbzFile } from './node.ts';
import { detectPanels, orderPanels } from './panels.ts';
import type { Pixels } from './pixels.ts';
import type { InputFile } from './import.ts';
import type { Manifest, Panel, Shape, TextRegion, TranslationFile, TranslationRef } from './types.ts';
import { assignPanels, StripDetector } from './webtoon.ts';
import type { OcrEngine } from './ocr-node.ts';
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
      return { path, manifest, translations, warnings: [], isKoma: true, close: input.close,
        files: input.files.filter((f) => f !== kj && !hrefs.has(f.name)) };
    }
    await input.close();
  }
  const imp = await importPath(path, { ...(opts.rtl !== undefined ? { defaultReadingDirection: opts.rtl ? 'rtl' : 'ltr' } : {}), ...(opts.lang ? { lang: opts.lang } : {}) });
  const translations: Record<string, TranslationFile> = {};
  for (const e of imp.extra ?? []) {
    const ref = imp.manifest.translations?.find((r) => r.href === e.name);
    if (ref) translations[ref.id] = e.data as TranslationFile;
  }
  return { path, manifest: imp.manifest, files: imp.files, translations, warnings: imp.warnings, isKoma: false, close: imp.close };
}

/** Lo que se escribe junto a koma.json: un fichero por traducción que lo tenga. */
export function workspaceExtras(ws: Workspace) {
  return (ws.manifest.translations ?? []).filter((r) => r.href && ws.translations[r.id]).map((r) => ({ name: r.href!, data: ws.translations[r.id] }));
}

/** Guarda el cómic como CBZ Koma (koma.json, traducciones, ComicInfo.xml coherente e imágenes tal cual). */
export async function saveWorkspace(ws: Workspace, out: string) {
  await writeCbzFile(out, ws.manifest, ws.files, workspaceExtras(ws));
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
export async function detectTextsIn(ws: Workspace, pages = ws.manifest.pages.map((_, i) => i), onPage?: (i: number) => void) {
  let letterHeight: number | undefined, added = 0;
  for (const i of pages) {
    const r = analyseBubbles(await pagePixels(ws, i), letterHeight ? { letterHeight } : {});
    if (r.letterHeight) letterHeight = r.letterHeight;
    added += addBubbles(ws, i, r.bubbles);
    onPage?.(i);
  }
  return { pages: pages.length, added };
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

/** Nombre sugerido para guardar: `<nombre>.koma.cbz` junto al original. */
export const suggestedOutput = (ws: Workspace) => ws.path.replace(/\/$/, '').replace(/(\.(cbz|zip|cbr|rar|pdf|epub|acbf|divina))?$/i, '') + (ws.isKoma && /\.cbz$/i.test(ws.path) ? '.cbz' : '.koma.cbz');
export const displayName = (ws: Workspace) => basename(ws.path);
