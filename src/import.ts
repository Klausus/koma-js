// Importador: imágenes de cómic o manga sin koma.json (carpeta, CBZ o CBR ya extraído) → manifiesto Koma.
// Funciona en el navegador y en Node: recibe una lista de ficheros que se leen bajo demanda.
import { isSafePath } from './book.ts';
import { parseComicInfo, type ComicInfo, type ComicInfoPage } from './comicinfo.ts';
import { probeImage } from './imagesize.ts';
import { addCreator, classify, mergeStoryAndArt, splitList } from './catalog.ts';
import { canonicalLang } from './lang.ts';
import type { ContentsEntry, LocalizedText, Manifest, Page, ReadingDirection, TranslationRef, Unit } from './types.ts';

/** Un fichero de entrada: nombre (ruta relativa con "/") y lectura bajo demanda. */
export interface InputFile {
  name: string;
  read(): Promise<Uint8Array>;
  /** Opcional: los primeros `n` bytes, sin leer el fichero entero (para la cabecera de las imágenes). */
  readHead?(n: number): Promise<Uint8Array>;
}

export interface ImportOptions {
  /** Dirección de lectura. Si no se indica, se toma de ComicInfo.xml (<Manga>YesAndRightToLeft</Manga> → rtl) o se asume ltr. */
  readingDirection?: ReadingDirection;
  /**
   * Dirección si no la indica ni `readingDirection` ni ComicInfo.xml, sin aviso (la decide quien
   * llama según el tipo de obra: manga de Mokuro → rtl, webtoon → ltr). Sin ella, se asume ltr con aviso.
   */
  defaultReadingDirection?: ReadingDirection;
  /** Idioma rotulado en las imágenes (BCP 47). Crea la traducción correspondiente con lettering "image". */
  lang?: string;
  /** Título de la publicación. Por defecto, <Title> de ComicInfo.xml. */
  title?: string;
  /** Título de la serie. Por defecto, <Series> de ComicInfo.xml. */
  series?: string;
  seriesId?: string;
  /** Qué es el archivo. Por defecto, un tomo si ComicInfo.xml trae <Volume>. */
  unit?: Unit;
  /** Identificador de la publicación. */
  id?: string;
  /** Marcar como doble página (spread) las que miden el doble de ancho que una página normal (markSpreads). Por defecto, sí. */
  detectSpreads?: boolean;
}

export interface ImportResult {
  manifest: Manifest;
  /** Ficheros que irán al CBZ, además de koma.json (sin la basura de sistema). */
  files: InputFile[];
  warnings: string[];
  /** Ficheros JSON adicionales del CBZ (p. ej. traducciones: koma/<id>.json). */
  extra?: { name: string; data: unknown }[];
}

export class ImportError extends Error {}

const PAGE_IMAGE = /\.(jpe?g|png|webp|gif)$/i;
const OTHER_IMAGE = /\.(avif|jxl|bmp|tiff?)$/i;
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

/**
 * Interpreta el texto de un marcador (Bookmark) de ComicInfo.xml:
 * "Capítulo 12", "Chapter 12.5", "Ch. 7", "Episodio 3", "第13話", "Extra"...
 */
export function parseBookmark(text: string): { type: string; number?: string } {
  // Número normalizado para ids estables entre archivos: "01" → "1", "3,5" → "3.5", "012.50" → "12.5".
  const num = (s: string) => {
    const [int, dec] = s.replace(',', '.').split('.');
    const i = String(Number(int));
    const d = dec?.replace(/0+$/, '');
    return d ? `${i}.${d}` : i;
  };
  let m = text.match(/^\s*(cap[ií]tulo|chapter|chap\.?|ch\.?|cap\.?|episodio|episode|ep\.?)\s*#?\s*(\d+(?:[.,]\d+)?)/i);
  if (m) return { type: /^(episod|ep)/i.test(m[1]) ? 'episode' : 'chapter', number: num(m[2]) };
  m = text.match(/第\s*(\d+(?:\.\d+)?)\s*[話话回章]/);
  if (m) return { type: 'chapter', number: num(m[1]) };
  if (/^\s*(extra|bonus|omake|especial|special)/i.test(text)) return { type: 'extra' };
  if (/^\s*(portada|cover)/i.test(text)) return { type: 'cover' };
  return { type: 'other' };
}

/** Ruta relativa resuelta dentro del archivo; undefined si se sale de él. */
export function resolvePath(base: string, href: string): string | undefined {
  const parts = base ? base.split('/') : [];
  for (const seg of href.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return undefined; parts.pop(); } else parts.push(seg);
  }
  return parts.join('/');
}

/**
 * Marca como doble página (spread) las páginas apaisadas que miden al menos 1,75 veces el ancho de
 * una página normal del libro (mediana de las verticales). Si la mayoría de las páginas son
 * apaisadas, la obra es de formato apaisado (diapositivas, tiras) y no se marca ninguna.
 */
export function markSpreads(pages: Page[]): void {
  const portrait = pages.filter((p) => p.height >= p.width).map((p) => p.width / p.height).sort((a, b) => a - b);
  if (!portrait.length || portrait.length < pages.length / 2) return;
  const normal = portrait[Math.floor(portrait.length / 2)];
  for (const p of pages) if (p.width > p.height && p.width / p.height >= 1.75 * normal) p.spread = true;
}

/** Autoría de un ComicInfo.xml: cada campo es una lista de nombres separados por comas. */
export function comicInfoCreators(ci: ComicInfo, lang = 'und') {
  const list: import('./types.ts').Creator[] = [];
  const roles: [keyof ComicInfo, string][] = [['writer', 'story'], ['penciller', 'art'], ['inker', 'inks'], ['colorist', 'colors'], ['letterer', 'letters'], ['coverArtist', 'cover'], ['editor', 'editor']];
  for (const [field, role] of roles) for (const name of splitList(ci[field] as string | undefined)) addCreator(list, name, role, lang);
  return mergeStoryAndArt(list);
}

/** Basura que añaden los sistemas operativos al comprimir. */
export function isJunk(name: string): boolean {
  return name.startsWith('__MACOSX/') || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(name) || /(^|\/)\._/.test(name);
}

/** Construye el manifiesto Koma de un conjunto de imágenes de página. */
export async function importImages(input: InputFile[], opts: ImportOptions = {}): Promise<ImportResult> {
  const warnings: string[] = [];
  if (input.some((f) => f.name === 'koma.json')) {
    throw new ImportError('El archivo ya tiene koma.json: ya es un archivo Koma.');
  }
  const files: InputFile[] = [];
  for (const f of input) {
    if (isJunk(f.name)) continue;
    if (!isSafePath(f.name)) { warnings.push(`«${f.name}» se descarta: ruta no segura.`); continue; }
    files.push(f);
  }

  const ciFile = files.find((f) => f.name.toLowerCase() === 'comicinfo.xml');
  const ci = ciFile ? parseComicInfo(new TextDecoder().decode(await ciFile.read())) : undefined;

  for (const f of files) {
    if (OTHER_IMAGE.test(f.name)) warnings.push(`«${f.name}»: formato no admitido como página (se usan JPEG, PNG, WebP y GIF); se conserva, pero un lector de CBZ podría mostrarlo como página.`);
  }
  const candidates = files.filter((f) => PAGE_IMAGE.test(f.name)).sort((a, b) => natural(a.name, b.name));
  if (!candidates.length) throw new ImportError('No hay imágenes de página (JPEG, PNG, WebP o GIF).');

  // <Page Image="n"> de ComicInfo.xml se refiere a la n-ésima imagen en orden natural (empezando en 0).
  const ciPage = new Map<InputFile, ComicInfoPage>();
  for (const cp of ci?.pages ?? []) {
    const f = candidates[cp.image];
    if (f) ciPage.set(f, cp);
    else warnings.push(`ComicInfo.xml: <Page Image="${cp.image}"> no corresponde a ninguna imagen; se ignora.`);
  }

  const pages: Page[] = [];
  const pageFiles: InputFile[] = [];
  const unreadable = new Set<InputFile>();
  for (const f of candidates) {
    const info = await probeImage(f);
    if (!info) {
      warnings.push(`«${f.name}» no es una imagen válida; se descarta.`);
      unreadable.add(f);
      continue;
    }
    const cp = ciPage.get(f);
    const page: Page = { id: `p${pages.length + 1}`, image: f.name, width: info.width, height: info.height };
    if (cp?.doublePage === true) page.spread = true;
    if (cp?.type === 'Deleted') warnings.push(`«${f.name}»: ComicInfo.xml la marca como Deleted; se conserva como página.`);
    pages.push(page);
    pageFiles.push(f);
  }
  if (!pages.length) throw new ImportError('Ninguna imagen de página se puede leer.');
  if (opts.detectSpreads !== false) markSpreads(pages.filter((p, k) => ciPage.get(pageFiles[k])?.doublePage === undefined));

  let readingDirection = opts.readingDirection;
  if (!readingDirection) {
    if (ci?.manga === 'YesAndRightToLeft') readingDirection = 'rtl';
    else if (ci?.manga === 'No' || ci?.manga === 'Yes') readingDirection = 'ltr';
    else if (opts.defaultReadingDirection) readingDirection = opts.defaultReadingDirection;
    else {
      readingDirection = 'ltr';
      warnings.push('No se ha indicado la dirección de lectura ni la trae ComicInfo.xml: se asume de izquierda a derecha.');
    }
  }

  const lang = opts.lang ?? ci?.languageISO;
  const key = lang ? canonicalLang(lang) : 'und'; // "und" = idioma no determinado (BCP 47)
  const loc = (t?: string): LocalizedText | undefined => (t ? { [key]: t } : undefined);
  const title = opts.title ?? ci?.title;
  const series = opts.series ?? ci?.series;
  const unit = opts.unit ?? (ci?.volume ? { type: 'volume', number: ci.volume } : undefined);
  const translations: TranslationRef[] | undefined = lang ? [{ id: key, lang: key, lettering: 'image' }] : undefined;

  // Índice desde los marcadores (Bookmark) de ComicInfo.xml: cada marcador empieza una entrada,
  // que acaba en la página anterior al siguiente. Ids estables entre archivos: ch-<número>.
  const contents: ContentsEntry[] = [];
  const ids = new Set(pages.map((p) => p.id));
  const uniqueId = (base: string) => {
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}-${n}`;
    ids.add(id);
    return id;
  };
  let marks = pageFiles.flatMap((f, k) => (ciPage.get(f)?.bookmark ? [{ k, text: ciPage.get(f)!.bookmark! }] : []));
  // Sin marcadores: si las páginas están repartidas en varias carpetas (Capítulo 1/, Capítulo 2/...),
  // cada carpeta es una entrada del índice.
  const dirOf = (name: string) => name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
  if (!marks.length && new Set(pages.map((p) => dirOf(p.image))).size > 1) {
    marks = pages.flatMap((p, k) => (k === 0 || dirOf(p.image) !== dirOf(pages[k - 1].image) ? [{ k, text: dirOf(p.image).split('/').pop() || '(raíz)' }] : []));
  }
  if (marks.length) {
    const cover = pageFiles.findIndex((f, k) => k < marks[0].k && ciPage.get(f)?.type === 'FrontCover');
    if (cover >= 0) contents.push({ id: uniqueId('cover'), type: 'cover', start: pages[cover].id, end: pages[cover].id });
    marks.forEach((m, n) => {
      const end = n + 1 < marks.length ? marks[n + 1].k - 1 : pages.length - 1;
      const { type, number } = parseBookmark(m.text);
      const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
      contents.push({
        id: uniqueId(prefix && number ? `${prefix}-${number}` : `s${n + 1}`),
        type,
        ...(number ? { number } : {}),
        title: { [key]: m.text },
        start: pages[m.k].id,
        end: pages[end].id,
      });
    });
  }

  // Catálogo desde ComicInfo.xml (D26): autoría por roles, sinopsis, géneros y etiquetas.
  const creators = ci ? comicInfoCreators(ci, key) : [];
  const catalog = ci ? classify([...splitList(ci.genre), ...splitList(ci.tags)], key) : {};
  if (ci?.manga === 'Yes' || ci?.manga === 'YesAndRightToLeft') catalog.categories = [...new Set(['manga', ...(catalog.categories ?? [])])];

  const manifest: Manifest = {
    koma: '0.1',
    ...(opts.id ? { id: opts.id } : {}),
    metadata: {
      ...(title ? { title: loc(title) } : {}),
      ...(ci?.summary ? { synopsis: { [key]: ci.summary } } : {}),
      ...(creators.length ? { creators } : {}),
      ...catalog,
      ...(series || opts.seriesId ? { series: { ...(opts.seriesId ? { id: opts.seriesId } : {}), ...(series ? { title: loc(series) } : {}) } } : {}),
      ...(unit ? { unit } : {}),
      readingDirection,
      layout: 'paged',
    },
    ...(contents.length ? { contents } : {}),
    ...(translations ? { translations } : {}),
    pages,
  };
  return { manifest, files: files.filter((f) => !unreadable.has(f)), warnings };
}
