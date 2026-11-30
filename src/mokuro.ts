// Importador Mokuro → Koma (spec, apéndice B). Mokuro (OCR de manga) guarda en <volumen>.mokuro,
// junto a la carpeta o el CBZ del volumen, las cajas de texto que detecta en cada página y su
// transcripción. Aquí se convierten en regiones de texto y en la traducción rotulada en la imagen,
// con el texto transcrito (útil para seleccionar, buscar o consultar el diccionario).
// Universal: navegador y Node.
import { importImages, ImportError, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { canonicalLang } from './lang.ts';
import type { TextRegion, TranslationFile, Unit } from './types.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** ¿Es un fichero .mokuro? (formato 0.2: title, volume y pages con blocks). */
export function isMokuro(data: unknown): boolean {
  return isObj(data) && Array.isArray(data.pages) && (typeof data.volume === 'string' || typeof data.volume_uuid === 'string');
}

/** "Vol 03", "Volume 3", "第3巻", "v03", "Tomo 3" → unidad volume 3. */
export function volumeUnit(name: string | undefined): Unit | undefined {
  if (!name) return undefined;
  const m = name.match(/(?:^|[^a-z])(?:vol(?:ume)?|tomo|v)\.?\s*(\d+(?:\.\d+)?)/i) ?? name.match(/第\s*(\d+)\s*巻/);
  return m ? { type: 'volume', number: String(Number(m[1])) } : undefined;
}

export interface MokuroImportResult extends ImportResult {
  extra: { name: string; data: unknown }[];
}

/**
 * Importa un volumen procesado con Mokuro. `images` son los ficheros del volumen (carpeta o CBZ,
 * con rutas relativas a su raíz) y `mokuro` el contenido del .mokuro ya leído como JSON.
 */
export async function importMokuro(images: InputFile[], mokuro: unknown, opts: ImportOptions = {}): Promise<MokuroImportResult> {
  if (!isMokuro(mokuro)) throw new ImportError('No es un fichero .mokuro (formato 0.2) válido.');
  const mk = mokuro as Obj;
  const lang = canonicalLang(opts.lang ?? 'ja');
  const uuid = (v: unknown) => (typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v) ? `urn:uuid:${v.toLowerCase()}` : undefined);
  const base = await importImages(images, {
    ...opts,
    lang,
    defaultReadingDirection: opts.defaultReadingDirection ?? 'rtl', // manga, salvo que ComicInfo.xml diga otra cosa
    title: opts.title ?? str(mk.volume),
    series: opts.series ?? str(mk.title),
    seriesId: opts.seriesId ?? uuid(mk.title_uuid),
    unit: opts.unit ?? volumeUnit(str(mk.volume)),
    id: opts.id ?? uuid(mk.volume_uuid),
  });
  const warnings = [...base.warnings];
  const pages = base.manifest.pages;

  // img_path es relativo a la carpeta del volumen. Mokuro quita la carpeta raíz duplicada al
  // descomprimir un CBZ, así que se admite también la coincidencia por final de ruta.
  const byImage = new Map(pages.map((p) => [p.image, p]));
  const find = (path: string) => byImage.get(path)
    ?? (() => {
      const hits = pages.filter((p) => p.image.endsWith(`/${path}`) || path.endsWith(`/${p.image}`));
      return hits.length === 1 ? hits[0] : undefined;
    })();

  const joiner = /^(ja|zh)\b/.test(lang) ? '' : ' ';
  const texts: Record<string, string> = {};
  let missing = 0, empty = 0, resized = 0, clamped = 0, blocks = 0;
  const done = new Set<string>();
  for (const mp of mk.pages as unknown[]) {
    if (!isObj(mp)) continue;
    const imgPath = str(mp.img_path);
    const page = imgPath ? find(imgPath) : undefined;
    if (!page) { missing++; continue; }
    if (done.has(page.id)) continue;
    done.add(page.id);
    // Coordenadas en píxeles de la imagen que procesó Mokuro (puede ser otra resolución).
    const w = Number(mp.img_width) > 0 ? Number(mp.img_width) : page.width;
    const h = Number(mp.img_height) > 0 ? Number(mp.img_height) : page.height;
    if (Math.abs(w / h - page.width / page.height) > 0.01) resized++;
    const found: { x: number; y: number; w: number; h: number; text: string }[] = [];
    for (const b of Array.isArray(mp.blocks) ? mp.blocks : []) {
      if (!isObj(b) || !Array.isArray(b.box) || b.box.length !== 4 || !b.box.every((v) => Number.isFinite(Number(v)))) continue;
      blocks++;
      const lines = (Array.isArray(b.lines) ? b.lines : []).filter((l): l is string => typeof l === 'string').map((l) => l.trim()).filter(Boolean);
      if (!lines.length) { empty++; continue; }
      const [x1, y1, x2, y2] = b.box.map(Number);
      const nx0 = Math.min(x1, x2) / w, ny0 = Math.min(y1, y2) / h, nx1 = Math.max(x1, x2) / w, ny1 = Math.max(y1, y2) / h;
      if ([nx0, ny0, nx1, ny1].some((v) => clamp01(v) !== v)) clamped++;
      const x = r4(clamp01(nx0)), y = r4(clamp01(ny0));
      const rw = r4(r4(clamp01(nx1)) - x), rh = r4(r4(clamp01(ny1)) - y);
      if (rw <= 0 || rh <= 0) continue;
      found.push({ x, y, w: rw, h: rh, text: lines.join(joiner) });
    }
    // Se conserva el orden de Mokuro: su detector (comic-text-detector) ya ordena las cajas para manga.
    const regions: TextRegion[] = found.map((f, i) => {
      const id = `${page.id}-t${i + 1}`;
      texts[id] = f.text;
      return { id, kind: 'other', shape: { type: 'rect', x: f.x, y: f.y, w: f.w, h: f.h } };
    });
    if (regions.length) page.texts = regions;
  }

  const ref = base.manifest.translations?.find((t) => t.id === lang);
  if (ref) ref.href = `koma/${lang}.json`;
  const version = str(mk.version);
  const title = base.manifest.metadata?.title?.[lang];
  const file: TranslationFile = {
    koma: '0.1', id: lang, lang,
    source: { type: 'original', tool: `mokuro${version ? ` ${version}` : ''}` },
    ...(title ? { title } : {}),
    texts,
  };

  const unprocessed = pages.length - done.size;
  if (missing) warnings.push(`${missing} página(s) del .mokuro no corresponden a ninguna imagen del volumen.`);
  if (unprocessed) warnings.push(`${unprocessed} página(s) del volumen no están en el .mokuro (sin procesar): se importan sin textos.`);
  if (empty) warnings.push(`${empty} caja(s) de texto sin transcripción se omiten.`);
  if (resized) warnings.push(`${resized} página(s) con otra proporción que la imagen que procesó Mokuro: revisa que las regiones encajen.`);
  if (clamped) warnings.push(`${clamped} caja(s) que se salían de la imagen se han recortado al borde.`);
  if (blocks) warnings.push('Las regiones siguen el orden de Mokuro: su detector las ordena para manga japonés (por zonas de la página, de derecha a izquierda), pero sin viñetas es aproximado. Van con kind "other": el OCR no distingue diálogo, cartela u onomatopeya.');

  return { ...base, warnings, extra: [{ name: `koma/${lang}.json`, data: file }] };
}
