// KomaBook: abre un CBZ (con o sin datos Koma) y da acceso a páginas, viñetas, textos y traducciones.
// Lectura tolerante (spec §6.6): campos desconocidos se ignoran; si koma.json falta, está roto o es de
// una versión mayor no soportada, el archivo se abre como un CBZ normal y se explica en `warnings`.
import { parseComicInfo, type ComicInfo } from './comicinfo.ts';
import { stripLayout, type StripLayout } from './geometry.ts';
import { imageInfo, mediaTypeOf, probeImage, type ImageInfo } from './imagesize.ts';
import { canonicalLang } from './lang.ts';
import { selectTranslation } from './select.ts';
import { bytesSource, type RandomAccessSource } from './sources.ts';
import type {
  ContentsEntry, Creator, Layout, LocalizedText, Manifest, Page, Panel, ReadingDirection, Shape, TextRegion,
  TranslationFile, TranslationRef, Unit,
} from './types.ts';
import { ZipReader, type ZipLimits } from './zip.ts';

/** Versión mayor de la especificación que entiende esta librería. */
export const SUPPORTED_MAJOR = 0;

export interface OpenKomaOptions {
  limits?: Partial<ZipLimits>;
  /** Manifiesto externo (`<nombre>.koma.json`): tiene prioridad sobre el interno (spec §2.3). */
  sidecarManifest?: Uint8Array | string;
  /** Paquetes de traducción externos (`<nombre>.koma.<algo>.json`). */
  sidecarTranslations?: (Uint8Array | string)[];
  /** Recursos de extensiones externos (`<nombre>.koma.pack`, spec §2.5): se buscan antes que en el interno. */
  sidecarPack?: RandomAccessSource | Uint8Array;
}

export interface BookPage extends Page {
  index: number;
  panels: Panel[];
  texts: TextRegion[];
}

export interface BookTranslation extends TranslationRef {
  /** Viene de un paquete externo junto al CBZ. */
  external: boolean;
}

export interface BookMetadata {
  title?: LocalizedText;
  seriesTitle?: LocalizedText;
  seriesId?: string;
  unit?: Unit;
  readingDirection: ReadingDirection;
  layout: Layout;
  /** Catálogo (D26). */
  synopsis?: LocalizedText;
  seriesSynopsis?: LocalizedText;
  creators: Creator[];
  categories: string[];
  genres: string[];
  tags?: Record<string, string[]>;
}

const IMAGE = /\.(jpe?g|png|webp|gif|avif|jxl|bmp)$/i;
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const text = (raw: Uint8Array | string) => (typeof raw === 'string' ? raw : new TextDecoder().decode(raw)).replace(/^﻿/, '');

/** Ruta relativa segura dentro del archivo (spec §2.4). */
export function isSafePath(p: unknown): p is string {
  return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(p) && !p.split('/').some((s) => s === '.' || s === '..');
}

function validShape(s: unknown): s is Shape {
  if (!isObj(s)) return false;
  if (s.type === 'rect') return [s.x, s.y, s.w, s.h].every(isNum) && s.w > 0 && s.h > 0;
  if (s.type === 'ellipse') return [s.cx, s.cy, s.rx, s.ry].every(isNum) && s.rx > 0 && s.ry > 0;
  if (s.type === 'polygon') return Array.isArray(s.points) && s.points.length >= 3 && s.points.every((p: unknown) => Array.isArray(p) && p.length >= 2 && isNum(p[0]) && isNum(p[1]));
  return false;
}

function localized(v: unknown): LocalizedText | undefined {
  if (!isObj(v)) return undefined;
  const out: LocalizedText = {};
  for (const [k, t] of Object.entries(v)) if (typeof t === 'string') out[canonicalLang(k)] = t;
  return Object.keys(out).length ? out : undefined;
}

export class KomaBook {
  /** El archivo tiene datos Koma válidos; si es false, se lee como un CBZ normal. */
  readonly isKoma: boolean;
  /** Avisos de la lectura tolerante: qué se ha ignorado y por qué. */
  readonly warnings: string[];
  readonly manifest?: Manifest;
  readonly metadata: BookMetadata;
  readonly pages: BookPage[];
  readonly translations: BookTranslation[];
  readonly contents: ContentsEntry[];
  readonly comicInfo?: ComicInfo;

  private readonly translationCache = new Map<string, Promise<TranslationFile | undefined>>();
  private readonly externalFiles = new Map<string, TranslationFile>();

  private readonly zip: ZipReader;
  private readonly sidecarPack?: RandomAccessSource;
  private packsPromise?: Promise<ZipReader[]>;
  private readonly limits?: Partial<ZipLimits>;

  private constructor(
    zip: ZipReader,
    init: {
      isKoma: boolean; warnings: string[]; manifest?: Manifest; metadata: BookMetadata; pages: BookPage[];
      translations: BookTranslation[]; contents: ContentsEntry[]; comicInfo?: ComicInfo; external: TranslationFile[];
      sidecarPack?: RandomAccessSource; limits?: Partial<ZipLimits>;
    },
  ) {
    this.zip = zip;
    this.sidecarPack = init.sidecarPack;
    this.limits = init.limits;
    this.isKoma = init.isKoma;
    this.warnings = init.warnings;
    this.manifest = init.manifest;
    this.metadata = init.metadata;
    this.pages = init.pages;
    this.translations = init.translations;
    this.contents = init.contents;
    this.comicInfo = init.comicInfo;
    for (const t of init.external) this.externalFiles.set(t.id, t);
  }

  /** Abre un CBZ desde una fuente de acceso aleatorio o desde bytes en memoria. */
  static async open(input: RandomAccessSource | Uint8Array, opts: OpenKomaOptions = {}): Promise<KomaBook> {
    const source = input instanceof Uint8Array ? bytesSource(input) : input;
    const zip = await ZipReader.open(source, opts.limits);
    const warnings: string[] = [];

    const ciName = zip.names().find((n) => n.toLowerCase() === 'comicinfo.xml');
    const comicInfo = ciName ? parseComicInfo(text(await zip.read(ciName))) : undefined;

    let manifest: Manifest | undefined;
    const raw = opts.sidecarManifest ?? (zip.has('koma.json') ? await zip.read('koma.json') : undefined);
    if (raw !== undefined) manifest = KomaBook.parseManifest(text(raw), zip, warnings);

    const external: TranslationFile[] = [];
    for (const r of opts.sidecarTranslations ?? []) {
      const t = KomaBook.parseTranslation(text(r), warnings, 'paquete de traducción externo');
      if (t) external.push(t);
    }

    const rd: ReadingDirection = manifest?.metadata?.readingDirection
      ?? (comicInfo?.manga === 'YesAndRightToLeft' ? 'rtl' : 'ltr');
    const metadata: BookMetadata = {
      title: localized(manifest?.metadata?.title),
      seriesTitle: localized(manifest?.metadata?.series?.title),
      seriesId: typeof manifest?.metadata?.series?.id === 'string' ? manifest.metadata.series.id : undefined,
      unit: manifest?.metadata?.unit,
      readingDirection: rd,
      layout: manifest?.metadata?.layout === 'scrolled' ? 'scrolled' : 'paged',
      synopsis: localized(manifest?.metadata?.synopsis),
      seriesSynopsis: localized(manifest?.metadata?.series?.synopsis),
      creators: (Array.isArray(manifest?.metadata?.creators) ? manifest!.metadata!.creators : [])
        .filter((c): c is Creator => isObj(c) && isObj(c.name) && Array.isArray(c.roles))
        .map((c) => ({ name: localized(c.name) ?? {}, roles: c.roles.filter((r): r is string => typeof r === 'string') })),
      categories: (Array.isArray(manifest?.metadata?.categories) ? manifest!.metadata!.categories : []).filter((x): x is string => typeof x === 'string'),
      genres: (Array.isArray(manifest?.metadata?.genres) ? manifest!.metadata!.genres : []).filter((x): x is string => typeof x === 'string'),
      tags: isObj(manifest?.metadata?.tags) ? manifest!.metadata!.tags : undefined,
    };

    let pages: BookPage[];
    if (manifest) {
      pages = manifest.pages.map((p, index) => ({ ...p, index, panels: p.panels ?? [], texts: p.texts ?? [] }));
    } else {
      // CBZ normal: imágenes en orden natural de nombre.
      const images = zip.names().filter((n) => IMAGE.test(n) && !n.startsWith('__MACOSX/') && !n.split('/').pop()!.startsWith('.')).sort(natural);
      pages = images.map((image, index) => ({ id: `p${index + 1}`, image, width: 0, height: 0, index, panels: [], texts: [] }));
    }

    const translations: BookTranslation[] = (manifest?.translations ?? []).map((t) => ({ ...t, external: false }));
    for (const t of external) {
      const ref: BookTranslation = { id: t.id, lang: t.lang, lettering: 'text', label: t.label, external: true };
      const i = translations.findIndex((x) => x.id === t.id);
      if (i >= 0) {
        translations[i] = ref;
        warnings.push(`La traducción «${t.id}» del paquete externo sustituye a la interna.`);
      } else {
        translations.push(ref);
      }
    }

    return new KomaBook(zip, {
      isKoma: !!manifest, warnings, manifest, metadata, pages, translations,
      contents: manifest?.contents ?? [], comicInfo, external,
      sidecarPack: opts.sidecarPack instanceof Uint8Array ? bytesSource(opts.sidecarPack) : opts.sidecarPack,
      limits: opts.limits,
    });
  }

  /** Interpreta koma.json con tolerancia. Devuelve undefined (CBZ normal) si no se puede usar. */
  private static parseManifest(json: string, zip: ZipReader, warnings: string[]): Manifest | undefined {
    let m: any;
    try { m = JSON.parse(json); } catch (e) {
      warnings.push(`koma.json no es JSON válido (${(e as Error).message}); se abre como CBZ normal.`);
      return undefined;
    }
    const version = isObj(m) && typeof m.koma === 'string' ? m.koma.match(/^(\d+)\.(\d+)$/) : null;
    if (!version) { warnings.push('koma.json no indica una versión válida; se abre como CBZ normal.'); return undefined; }
    if (Number(version[1]) !== SUPPORTED_MAJOR) {
      warnings.push(`koma.json es de la versión ${m.koma}, no soportada por esta librería; se abre como CBZ normal.`);
      return undefined;
    }
    if (Number(version[2]) > 1) warnings.push(`koma.json es de la versión ${m.koma}: se ignoran los campos que esta librería no conoce.`);
    if (!Array.isArray(m.pages) || !m.pages.length) { warnings.push('koma.json no tiene páginas; se abre como CBZ normal.'); return undefined; }

    const pages: Page[] = [];
    for (const [i, p] of m.pages.entries()) {
      if (!isObj(p) || typeof p.id !== 'string' || !isSafePath(p.image) || !zip.has(p.image)) {
        warnings.push(`Página ${i + 1} ignorada: id o imagen no válidos, o la imagen no existe.`);
        continue;
      }
      const panels = (Array.isArray(p.panels) ? p.panels : []).filter((x: any) => isObj(x) && typeof x.id === 'string' && validShape(x.shape));
      const texts = (Array.isArray(p.texts) ? p.texts : []).filter((x: any) => isObj(x) && typeof x.id === 'string' && validShape(x.shape))
        .map((x: any) => ({ ...x, kind: typeof x.kind === 'string' && !x.kind.startsWith('x-') ? x.kind : 'other' }));
      const page: Page = { ...(p as Page), width: isNum(p.width) ? p.width : 0, height: isNum(p.height) ? p.height : 0, panels, texts };
      if (p.depth !== undefined && !isSafePath(p.depth)) {
        warnings.push(`Página ${i + 1}: la ruta del mapa de profundidad no es segura; se ignora.`);
        delete page.depth;
      }
      pages.push(page);
    }
    if (!pages.length) { warnings.push('Ninguna página de koma.json es válida; se abre como CBZ normal.'); return undefined; }

    const translations: TranslationRef[] = [];
    for (const t of Array.isArray(m.translations) ? m.translations : []) {
      if (!isObj(t) || typeof t.id !== 'string' || typeof t.lang !== 'string' || (t.lettering !== 'image' && t.lettering !== 'text')) continue;
      if (t.href !== undefined && !isSafePath(t.href)) { warnings.push(`Traducción «${t.id}» ignorada: ruta no segura.`); continue; }
      translations.push({ ...(t as TranslationRef), lang: canonicalLang(t.lang) });
    }
    const contents = (Array.isArray(m.contents) ? m.contents : []).filter((c: any) => isObj(c) && typeof c.id === 'string' && typeof c.start === 'string' && typeof c.end === 'string');
    const md = isObj(m.metadata) ? m.metadata : {};
    return {
      ...m,
      metadata: {
        ...md,
        readingDirection: md.readingDirection === 'rtl' || md.readingDirection === 'ltr' ? md.readingDirection : undefined,
      },
      pages, translations, contents,
    };
  }

  private static parseTranslation(json: string, warnings: string[], what: string): TranslationFile | undefined {
    let t: any;
    try { t = JSON.parse(json); } catch (e) {
      warnings.push(`${what}: no es JSON válido (${(e as Error).message}); se ignora.`);
      return undefined;
    }
    if (!isObj(t) || typeof t.id !== 'string' || typeof t.lang !== 'string' || !isObj(t.texts)) {
      warnings.push(`${what}: le faltan id, lang o texts; se ignora.`);
      return undefined;
    }
    const texts: Record<string, string> = {};
    for (const [k, v] of Object.entries(t.texts)) if (typeof v === 'string') texts[k] = v;
    return { ...(t as TranslationFile), lang: canonicalLang(t.lang), texts };
  }

  /** Nombres de todos los ficheros del archivo. */
  files(): string[] {
    return this.zip.names();
  }

  /** Lee un fichero del archivo (solo rutas seguras, spec §2.4). */
  async read(path: string): Promise<Uint8Array> {
    if (!isSafePath(path)) throw new Error(`Ruta no segura: «${path}»`);
    return this.zip.read(path);
  }

  /** Bytes de la imagen de una página y su tipo. */
  async pageImage(index: number): Promise<{ bytes: Uint8Array; mediaType: string }> {
    const page = this.pages[index];
    if (!page) throw new RangeError(`No existe la página ${index}.`);
    const bytes = await this.zip.read(page.image);
    return { bytes, mediaType: imageInfo(bytes)?.mediaType ?? mediaTypeOf(page.image) ?? 'application/octet-stream' };
  }

  /** Tamaño real de la imagen de una página, leyendo solo su cabecera cuando es posible. */
  async pageInfo(index: number): Promise<ImageInfo | undefined> {
    const page = this.pages[index];
    if (!page) throw new RangeError(`No existe la página ${index}.`);
    return probeImage({ read: () => this.zip.read(page.image), readHead: (n) => this.zip.readHead(page.image, n) });
  }

  /**
   * `koma.pack` abiertos (spec §2.5): el externo primero y después el interno. Un pack interno
   * comprimido o dañado se ignora con un aviso.
   */
  private packs(): Promise<ZipReader[]> {
    this.packsPromise ??= (async () => {
      const out: ZipReader[] = [];
      const tryOpen = async (src: RandomAccessSource, what: string) => {
        try { out.push(await ZipReader.open(src, this.limits)); } catch (e) { this.warnings.push(`${what} no es un ZIP válido (${(e as Error).message}); se ignora.`); }
      };
      if (this.sidecarPack) await tryOpen(this.sidecarPack, 'El koma.pack externo');
      if (this.zip.has('koma.pack')) {
        const inner = await this.zip.storedSource('koma.pack');
        if (inner) await tryOpen(inner, 'koma.pack');
        else this.warnings.push('koma.pack está comprimido dentro del CBZ (debe guardarse sin comprimir); se ignora.');
      }
      return out;
    })();
    return this.packsPromise;
  }

  /** Lee un recurso de `koma.pack` (spec §2.5), o undefined si no está. */
  async packFile(path: string): Promise<Uint8Array | undefined> {
    if (!isSafePath(path)) return undefined;
    for (const pack of await this.packs()) if (pack.has(path)) return pack.read(path);
    return undefined;
  }

  /** Nombres de los recursos de todos los `koma.pack`, sin repetir. */
  async packFiles(): Promise<string[]> {
    return [...new Set((await this.packs()).flatMap((p) => p.names()))];
  }

  /** Mapa de profundidad de una página (extensión `depth`, spec §10.1): PNG gris, o undefined. */
  async depthMap(index: number): Promise<Uint8Array | undefined> {
    const page = this.pages[index];
    if (!page) throw new RangeError(`No existe la página ${index}.`);
    if (!page.depth) return undefined;
    try { return await this.packFile(page.depth); } catch (e) {
      this.warnings.push(`Mapa de profundidad «${page.depth}» ilegible (${(e as Error).message}).`);
      return undefined;
    }
  }

  /** Carga una traducción (con caché). Devuelve undefined si no existe o no se puede leer. */
  translation(id: string): Promise<TranslationFile | undefined> {
    let p = this.translationCache.get(id);
    if (!p) {
      p = (async () => {
        const ext = this.externalFiles.get(id);
        if (ext) return ext;
        const ref = this.translations.find((t) => t.id === id);
        if (!ref?.href || !this.zip.has(ref.href)) return undefined;
        const t = KomaBook.parseTranslation(text(await this.zip.read(ref.href)), this.warnings, ref.href);
        if (t && (t.id !== ref.id || t.lang !== ref.lang)) {
          this.warnings.push(`${ref.href}: declara id «${t.id}» y lang «${t.lang}», distintos de los del manifiesto.`);
        }
        return t;
      })();
      this.translationCache.set(id, p);
    }
    return p;
  }

  /** Elige la traducción para los idiomas preferidos del usuario (spec §6.3). */
  chooseTranslation(prefs: string[], remembered?: string): string | null {
    return selectTranslation(this.translations, prefs, remembered);
  }

  /** Título de la publicación en una traducción, con respaldo al título del manifiesto y de ComicInfo.xml. */
  async title(translationId?: string): Promise<string | undefined> {
    if (translationId) {
      const t = await this.translation(translationId);
      if (t?.title) return t.title;
      const lang = this.translations.find((x) => x.id === translationId)?.lang;
      if (lang && this.metadata.title?.[lang]) return this.metadata.title[lang];
    }
    const titles = this.metadata.title;
    return (titles && Object.values(titles)[0]) ?? this.comicInfo?.title;
  }

  /** Disposición de la tira vertical (layout "scrolled"), para posicionar los tramos (spec §6.5). */
  strip(): StripLayout {
    return stripLayout(this.pages.map((p) => ({ width: p.width || 1, height: p.height || 1 })));
  }

  async close(): Promise<void> {
    await this.zip.source.close?.();
    await this.sidecarPack?.close?.();
  }
}

/** Abre un CBZ (Koma o normal). Atajo de `KomaBook.open`. */
export function openKoma(input: RandomAccessSource | Uint8Array, opts?: OpenKomaOptions): Promise<KomaBook> {
  return KomaBook.open(input, opts);
}
