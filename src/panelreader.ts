// Importador PanelReader → Koma (spec, apéndice B). PanelReader (Kaito0/panelreader.koplugin) es un
// plugin de KOReader que lee las viñetas de un JSON junto al CBZ: `<libro>.json` con el sentido de
// lectura y, por página, rectángulos normalizados (0–1). Hay una variante con capítulos: un índice
// con `chapters` y un JSON por capítulo. Aquí solo se lee el formato (no se usa código de PanelReader,
// que es AGPL). Universal: navegador y Node.
import { importImages, ImportError, parseBookmark, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import type { ContentsEntry, Page, Panel } from './types.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const baseName = (p: string) => p.split('/').pop()!.toLowerCase();

/** ¿Es un JSON de PanelReader? (de un libro o índice de capítulos). */
export function isPanelReaderJson(data: unknown): boolean {
  if (!isObj(data)) return false;
  if (Array.isArray(data.chapters) && (typeof data.archive_name === 'string' || typeof data.total_chapters === 'number')) return true;
  const pages = data.pages;
  if (Array.isArray(pages)) return pages.some((p) => isObj(p) && Array.isArray(p.panels));
  if (isObj(pages)) return Object.values(pages).some((v) => Array.isArray(v));
  return Array.isArray(data.panels) && typeof data.reading_direction === 'string';
}

interface PrPage { page?: number; image?: string; panels: unknown[] }

/** Páginas de un JSON de libro, en cualquiera de sus formas (lista, diccionario o `panels` suelto). */
function pagesOf(data: Obj): PrPage[] {
  if (Array.isArray(data.pages)) {
    return data.pages.filter(isObj).map((p) => ({
      page: typeof p.page === 'number' ? p.page : undefined,
      image: typeof p.image === 'string' ? p.image : typeof p.filename === 'string' ? p.filename : undefined,
      panels: Array.isArray(p.panels) ? p.panels : [],
    }));
  }
  if (isObj(data.pages)) {
    return Object.entries(data.pages).map(([k, v]) => ({
      ...(/^\d+$/.test(k) ? { page: Number(k) } : { image: k }),
      panels: Array.isArray(v) ? v : [],
    }));
  }
  if (Array.isArray(data.panels)) return [{ page: 1, panels: data.panels }];
  return [];
}

export interface PanelReaderOptions extends ImportOptions {
  /** Lee otro JSON por su nombre, relativo al JSON principal (los capítulos del índice). */
  loadJson?: (name: string) => Promise<unknown>;
}

/**
 * Importa un cómic con su JSON de PanelReader. `images` son los ficheros del cómic (carpeta, CBZ o
 * CBR extraído) y `data` el JSON principal ya leído. Las páginas se asocian por nombre de imagen y,
 * si no lo hay, por número de página en orden natural (el mismo que usa KOReader).
 */
export async function importPanelReader(images: InputFile[], data: unknown, opts: PanelReaderOptions = {}): Promise<ImportResult> {
  if (!isPanelReaderJson(data)) throw new ImportError('No es un JSON de PanelReader.');
  const json = data as Obj;
  const rd = json.reading_direction === 'rtl' ? 'rtl' : json.reading_direction === 'ltr' ? 'ltr' : undefined;
  const base = await importImages(images, { ...opts, readingDirection: opts.readingDirection ?? rd });
  const warnings = [...base.warnings];
  const pages = base.manifest.pages;
  const byImage = new Map<string, Page[]>();
  for (const p of pages) byImage.set(baseName(p.image), [...(byImage.get(baseName(p.image)) ?? []), p]);

  // Capítulos: un JSON por capítulo, con las páginas numeradas dentro de cada uno.
  const sections: { name?: string; offset: number; pages: PrPage[] }[] = [];
  if (Array.isArray(json.chapters)) {
    let offset = 0;
    for (const ch of json.chapters.filter(isObj)) {
      const total = Number(ch.total_pages);
      const file = typeof ch.json_file === 'string' ? ch.json_file : undefined;
      let chData: unknown;
      if (file && opts.loadJson) {
        try { chData = await opts.loadJson(file); } catch { chData = undefined; }
      }
      if (!isObj(chData)) warnings.push(`PanelReader: no se puede leer el JSON del capítulo «${String(ch.name ?? file ?? '?')}»; sus páginas quedan sin viñetas.`);
      sections.push({ name: typeof ch.name === 'string' ? ch.name : undefined, offset, pages: isObj(chData) ? pagesOf(chData) : [] });
      offset += Number.isFinite(total) && total > 0 ? total : isObj(chData) ? pagesOf(chData).length : 0;
    }
    if (offset !== pages.length) warnings.push(`PanelReader: los capítulos suman ${offset} páginas y el cómic tiene ${pages.length}.`);
  } else {
    sections.push({ offset: 0, pages: pagesOf(json) });
    const total = Number(json.total_pages);
    if (Number.isFinite(total) && total > 0 && total !== pages.length) warnings.push(`PanelReader: el JSON dice ${total} páginas y el cómic tiene ${pages.length}.`);
  }

  let byName = 0, byNumber = 0, unmatched = 0, clamped = 0, dropped = 0;
  const assigned = new Set<Page>();
  for (const sec of sections) {
    sec.pages.forEach((pr, k) => {
      // Por nombre de imagen (si es único); si no, por número de página (desde 1) o por posición.
      const named = pr.image ? byImage.get(baseName(pr.image)) : undefined;
      let page = named?.length === 1 ? named[0] : undefined;
      if (page) byName++;
      else {
        page = pages[sec.offset + (pr.page ?? k + 1) - 1];
        if (page) byNumber++;
      }
      if (!page) { unmatched++; return; }
      if (assigned.has(page)) { unmatched++; return; }
      assigned.add(page);
      const panels: Panel[] = [];
      for (const raw of pr.panels) {
        if (!isObj(raw)) { dropped++; continue; }
        const [x, y, w, h] = [raw.x, raw.y, raw.w, raw.h].map(Number);
        if (![x, y, w, h].every(Number.isFinite)) { dropped++; continue; }
        const x0 = clamp01(x), y0 = clamp01(y), x1 = clamp01(x + w), y1 = clamp01(y + h);
        if (x0 !== x || y0 !== y || x1 !== x + w || y1 !== y + h) clamped++;
        const rx = r4(x0), ry = r4(y0), rw = r4(r4(x1) - rx), rh = r4(r4(y1) - ry);
        if (rw <= 0 || rh <= 0) { dropped++; continue; }
        panels.push({ id: `${page.id}-v${panels.length + 1}`, shape: { type: 'rect', x: rx, y: ry, w: rw, h: rh } });
      }
      if (panels.length) page.panels = panels;
    });
  }

  // Índice desde los capítulos (si el cómic no traía ya uno de ComicInfo.xml o subcarpetas).
  if (sections.some((s) => s.name) && !base.manifest.contents?.length) {
    const contents: ContentsEntry[] = [];
    const ids = new Set(pages.map((p) => p.id));
    const uniqueId = (s: string) => { let id = s; for (let n = 2; ids.has(id); n++) id = `${s}-${n}`; ids.add(id); return id; };
    const lang = Object.keys(base.manifest.metadata?.title ?? {})[0] ?? (opts.lang ? opts.lang : 'und');
    sections.forEach((s, n) => {
      const start = pages[s.offset];
      const next = sections[n + 1];
      const end = pages[Math.min(pages.length, next ? next.offset : pages.length) - 1];
      if (!start || !end || pages.indexOf(end) < pages.indexOf(start)) return;
      const title = s.name ?? `${n + 1}`;
      const { type, number } = parseBookmark(title);
      const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
      contents.push({ id: uniqueId(prefix && number ? `${prefix}-${number}` : `s${n + 1}`), type, ...(number ? { number } : {}), title: { [lang]: title }, start: start.id, end: end.id });
    });
    if (contents.length) base.manifest.contents = contents;
  }

  if (unmatched) warnings.push(`PanelReader: ${unmatched} página(s) del JSON no corresponden a ninguna imagen del cómic (o repiten una ya asignada).`);
  if (byName && byNumber) warnings.push(`PanelReader: ${byNumber} página(s) se han asociado por número porque el JSON no da el nombre de su imagen.`);
  if (clamped) warnings.push(`PanelReader: ${clamped} viñeta(s) que se salían de la página se han recortado al borde.`);
  if (dropped) warnings.push(`PanelReader: ${dropped} viñeta(s) vacías o mal formadas se descartan.`);
  return { ...base, warnings };
}
