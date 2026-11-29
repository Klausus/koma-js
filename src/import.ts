// Importador: imágenes de cómic o manga sin koma.json (carpeta, CBZ o CBR ya extraído) → manifiesto Koma.
// Funciona en el navegador y en Node: recibe una lista de ficheros que se leen bajo demanda.
import { isSafePath } from './book.ts';
import { parseComicInfo } from './comicinfo.ts';
import { imageInfo } from './imagesize.ts';
import { canonicalLang } from './lang.ts';
import type { LocalizedText, Manifest, Page, ReadingDirection, TranslationRef, Unit } from './types.ts';

/** Un fichero de entrada: nombre (ruta relativa con "/") y lectura bajo demanda. */
export interface InputFile {
  name: string;
  read(): Promise<Uint8Array>;
}

export interface ImportOptions {
  /** Dirección de lectura. Si no se indica, se toma de ComicInfo.xml (<Manga>YesAndRightToLeft</Manga> → rtl) o se asume ltr. */
  readingDirection?: ReadingDirection;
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
  /** Marcar como doble página (spread) las imágenes más anchas que altas. Por defecto, sí. */
  detectSpreads?: boolean;
}

export interface ImportResult {
  manifest: Manifest;
  /** Ficheros que irán al CBZ, además de koma.json (sin la basura de sistema). */
  files: InputFile[];
  warnings: string[];
}

export class ImportError extends Error {}

const PAGE_IMAGE = /\.(jpe?g|png|webp|gif)$/i;
const OTHER_IMAGE = /\.(avif|jxl|bmp|tiff?)$/i;
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });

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

  const pages: Page[] = [];
  const unreadable = new Set<InputFile>();
  for (const f of candidates) {
    const info = imageInfo(await f.read());
    if (!info) {
      warnings.push(`«${f.name}» no es una imagen válida; se descarta.`);
      unreadable.add(f);
      continue;
    }
    const page: Page = { id: `p${pages.length + 1}`, image: f.name, width: info.width, height: info.height };
    if (opts.detectSpreads !== false && info.width > info.height) page.spread = true;
    pages.push(page);
  }
  if (!pages.length) throw new ImportError('Ninguna imagen de página se puede leer.');

  let readingDirection = opts.readingDirection;
  if (!readingDirection) {
    if (ci?.manga === 'YesAndRightToLeft') readingDirection = 'rtl';
    else {
      readingDirection = 'ltr';
      if (ci?.manga !== 'No' && ci?.manga !== 'Yes') warnings.push('No se ha indicado la dirección de lectura ni la trae ComicInfo.xml: se asume de izquierda a derecha.');
    }
  }

  const lang = opts.lang ?? ci?.languageISO;
  const key = lang ? canonicalLang(lang) : 'und'; // "und" = idioma no determinado (BCP 47)
  const loc = (t?: string): LocalizedText | undefined => (t ? { [key]: t } : undefined);
  const title = opts.title ?? ci?.title;
  const series = opts.series ?? ci?.series;
  const unit = opts.unit ?? (ci?.volume ? { type: 'volume', number: ci.volume } : undefined);
  const translations: TranslationRef[] | undefined = lang ? [{ id: key, lang: key, lettering: 'image' }] : undefined;

  const manifest: Manifest = {
    koma: '0.1',
    ...(opts.id ? { id: opts.id } : {}),
    metadata: {
      ...(title ? { title: loc(title) } : {}),
      ...(series || opts.seriesId ? { series: { ...(opts.seriesId ? { id: opts.seriesId } : {}), ...(series ? { title: loc(series) } : {}) } } : {}),
      ...(unit ? { unit } : {}),
      readingDirection,
      layout: 'paged',
    },
    ...(translations ? { translations } : {}),
    pages,
  };
  return { manifest, files: files.filter((f) => !unreadable.has(f)), warnings };
}
