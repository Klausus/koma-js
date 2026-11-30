// Importador EPUB → Koma (spec, apéndice B): cómics y mangas en EPUB, sobre todo de diseño fijo
// (los que generan KCC y muchas editoriales). Cada página del spine aporta su imagen, sin
// recomprimir; del propio EPUB salen el sentido de lectura, las dobles páginas, el índice y los
// metadatos. Universal: navegador y Node.
import { isSafePath } from './book.ts';
import { ImportError, markSpreads, parseBookmark, resolvePath, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { probeImage } from './imagesize.ts';
import { addCreator, AUTHOR, classify, htmlText, resolveAuthors } from './catalog.ts';
import { canonicalLang } from './lang.ts';
import type { ContentsEntry, Creator, LocalizedText, Manifest, Page, TranslationRef, Unit } from './types.ts';
import { child, childrenOf, parseXml, textOf, type XmlElement } from './xml.ts';

const PAGE_IMAGE = /\.(jpe?g|png|webp|gif)$/i;
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** ¿Es un EPUB? (tiene META-INF/container.xml). */
export const isEpub = (files: InputFile[]) => files.some((f) => f.name === 'META-INF/container.xml');

/** Todos los descendientes de un elemento. */
function* walk(el: XmlElement): Generator<XmlElement> {
  for (const c of el.children) if (typeof c !== 'string') { yield c; yield* walk(c); }
}

/** Atributo por nombre local (`xlink:href` → `href`, ya que el lector de XML quita el prefijo). */
const attr = (el: XmlElement, name: string) => el.attrs[name];

/** Ruta de un enlace relativo a un fichero, sin el fragmento. */
function resolveHref(from: string, href: string): string | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return undefined;
  const clean = href.split('#')[0];
  let path: string | undefined;
  try { path = resolvePath(dirOf(from), decodeURIComponent(clean)); } catch { path = resolvePath(dirOf(from), clean); }
  return path;
}

interface TocEntry { title: string; path: string; depth: number }

/** Índice: documento de navegación de EPUB 3 (nav epub:type="toc") o NCX de EPUB 2. */
function readToc(nav: XmlElement | undefined, navPath: string | undefined, ncx: XmlElement | undefined, ncxPath: string | undefined): TocEntry[] {
  const out: TocEntry[] = [];
  if (nav && navPath) {
    const tocNav = [...walk(nav)].find((e) => e.name === 'nav' && /\btoc\b/.test(attr(e, 'type') ?? '')) ?? [...walk(nav)].find((e) => e.name === 'nav');
    const visit = (ol: XmlElement | undefined, depth: number) => {
      for (const li of childrenOf(ol, 'li')) {
        const a = child(li, 'a') ?? child(li, 'span');
        const href = a ? attr(a, 'href') : undefined;
        const path = href ? resolveHref(navPath, href) : undefined;
        const title = textOf(a).replace(/\s+/g, ' ').trim();
        if (path && title) out.push({ title, path, depth });
        visit(child(li, 'ol'), depth + 1);
      }
    };
    if (tocNav) visit(child(tocNav, 'ol'), 0);
    if (out.length) return out;
  }
  if (ncx && ncxPath) {
    const visit = (parent: XmlElement | undefined, depth: number) => {
      for (const np of childrenOf(parent, 'navPoint')) {
        const title = textOf(child(child(np, 'navLabel'), 'text')).replace(/\s+/g, ' ').trim();
        const src = attr(child(np, 'content') ?? { name: '', attrs: {}, children: [] }, 'src');
        const path = src ? resolveHref(ncxPath, src) : undefined;
        if (path && title) out.push({ title, path, depth });
        visit(np, depth + 1);
      }
    };
    visit(child(ncx, 'navMap'), 0);
  }
  return out;
}

/** Importa un EPUB de cómic o manga. `input` son las entradas del EPUB (un ZIP). */
export async function importEpub(input: InputFile[], opts: ImportOptions = {}): Promise<ImportResult> {
  const warnings: string[] = [];
  const byName = new Map(input.map((f) => [f.name, f]));
  const xml = async (name: string) => {
    const f = byName.get(name);
    if (!f) return undefined;
    try { return parseXml(new TextDecoder().decode(await f.read())); } catch { return undefined; }
  };

  // --- Paquete (OPF) ---
  const container = await xml('META-INF/container.xml');
  if (!container) throw new ImportError('No es un EPUB válido (falta META-INF/container.xml).');
  const rootfile = [...walk(container)].find((e) => e.name === 'rootfile' && attr(e, 'full-path'));
  const opfPath = rootfile ? attr(rootfile, 'full-path') : undefined;
  const opf = opfPath ? await xml(opfPath) : undefined;
  if (!opf || !opfPath) throw new ImportError('EPUB sin paquete OPF legible.');
  const metadata = child(opf, 'metadata');
  const manifestEl = child(opf, 'manifest');
  const spineEl = child(opf, 'spine');
  const items = new Map<string, { href: string; type: string; props: string }>();
  for (const it of childrenOf(manifestEl, 'item')) {
    const href = attr(it, 'href') ? resolveHref(opfPath, attr(it, 'href')) : undefined;
    if (attr(it, 'id') && href) items.set(attr(it, 'id'), { href, type: attr(it, 'media-type') ?? '', props: attr(it, 'properties') ?? '' });
  }

  // DRM: si alguna imagen está cifrada, no se puede importar (el cifrado de fuentes sí es normal).
  const encryption = await xml('META-INF/encryption.xml');
  const encrypted = new Set([...walk(encryption ?? { name: '', attrs: {}, children: [] })].filter((e) => e.name === 'CipherReference').map((e) => attr(e, 'URI')).filter(Boolean).map((u) => decodeURIComponent(u)));
  if ([...items.values()].some((i) => i.type.startsWith('image/') && encrypted.has(i.href))) throw new ImportError('El EPUB tiene DRM (imágenes cifradas): no se puede importar.');

  // --- Metadatos del OPF ---
  const metas = childrenOf(metadata, 'meta');
  const metaProp = (p: string) => metas.find((m) => attr(m, 'property') === p && !attr(m, 'refines'));
  const metaName = (n: string) => metas.find((m) => attr(m, 'name') === n)?.attrs.content;
  const fixedLayout = textOf(metaProp('rendition:layout')).trim() === 'pre-paginated' || metaName('fixed-layout') === 'true';
  const declaredLang = textOf(child(metadata, 'language')).trim();
  const lang = opts.lang ? canonicalLang(opts.lang) : declaredLang ? canonicalLang(declaredLang) : undefined;
  const key = lang ?? 'und';

  // --- Páginas: la imagen de cada documento del spine ---
  const ppd = attr(spineEl ?? { name: '', attrs: {}, children: [] }, 'page-progression-direction');
  const writingMode = metaName('primary-writing-mode') ?? '';
  type Raw = { image: string; side?: 'left' | 'right' | 'center'; spinePath: string };
  const raws: Raw[] = [];
  let multiImage = 0, textPages = 0, textOnly = 0, svgOnly = 0, missing = 0, kccPanelView = false;
  for (const ref of childrenOf(spineEl, 'itemref')) {
    const item = items.get(attr(ref, 'idref') ?? '');
    if (!item) continue;
    const props = `${attr(ref, 'properties') ?? ''}`;
    const side = /page-spread-left/.test(props) ? 'left' : /page-spread-right/.test(props) ? 'right' : /page-spread-center|spread-none/.test(props) ? 'center' : undefined;
    if (item.type.startsWith('image/')) { raws.push({ image: item.href, side, spinePath: item.href }); continue; }
    const doc = await xml(item.href);
    if (!doc) { missing++; continue; }
    const images: string[] = [];
    let text = '';
    for (const e of walk(doc)) {
      if (e.name === 'img' || e.name === 'image') {
        const src = attr(e, 'src') ?? attr(e, 'href');
        const path = src ? resolveHref(item.href, src) : undefined;
        if (path && !images.includes(path)) images.push(path);
      }
      if (/app-amzn-magnify/.test(attr(e, 'class') ?? '')) kccPanelView = true;
    }
    // Texto visible (sin el «.» oculto que pone KCC ni los títulos del <head>).
    const body = child(doc, 'body');
    if (body) text = textOf(body).replace(/\s+/g, '').replace(/^\.$/, '');
    const pageImages = images.filter((p) => PAGE_IMAGE.test(p));
    if (!pageImages.length) { if (images.length) svgOnly++; else if (text) textOnly++; continue; }
    if (pageImages.length > 1) multiImage++;
    if (text.length > 20) textPages++;
    pageImages.forEach((image, k) => raws.push({ image, side: k === 0 ? side : undefined, spinePath: item.href }));
  }

  // Portada que no está en el spine (EPUB 3: properties="cover-image"; EPUB 2: <meta name="cover">).
  const coverItem = [...items.values()].find((i) => /\bcover-image\b/.test(i.props)) ?? items.get(metaName('cover') ?? '');
  if (coverItem && PAGE_IMAGE.test(coverItem.href) && !raws.some((r) => r.image === coverItem.href) && byName.has(coverItem.href)) {
    raws.unshift({ image: coverItem.href, spinePath: '' });
    warnings.push('La portada del EPUB no estaba entre las páginas: se añade como primera página.');
  }

  // Imágenes repetidas (la misma imagen en dos páginas) y que faltan.
  const seen = new Set<string>();
  const unique: Raw[] = [];
  let dupes = 0;
  for (const r of raws) {
    if (seen.has(r.image)) { dupes++; continue; }
    if (!byName.has(r.image)) { missing++; continue; }
    seen.add(r.image);
    unique.push(r);
  }
  if (!unique.length) throw new ImportError(fixedLayout ? 'El EPUB no tiene ninguna imagen de página.' : 'El EPUB no tiene imágenes de página: parece un libro de texto, no un cómic.');

  // Nombres: se conservan si su orden natural ya es el de lectura (S12); si no, se numeran.
  const paths = unique.map((r) => r.image);
  const ordered = paths.every((p, i) => i === 0 || natural(paths[i - 1], p) < 0) && paths.every((p) => isSafePath(p));
  const pad = Math.max(3, String(unique.length).length);
  const pages: Page[] = [];
  const files: InputFile[] = [];
  const firstPageOf = new Map<string, number>(); // documento del spine → índice de su primera página
  for (const [i, r] of unique.entries()) {
    const file = byName.get(r.image)!;
    const info = await probeImage(file);
    if (!info) { missing++; continue; }
    const name = ordered ? r.image : `images/${String(i).padStart(pad, '0')}-${r.image.split('/').pop()}`;
    const page: Page = { id: `p${pages.length + 1}`, image: name, width: info.width, height: info.height };
    if (r.side) page.side = r.side;
    if (!firstPageOf.has(r.spinePath)) firstPageOf.set(r.spinePath, pages.length);
    pages.push(page);
    files.push({ name, read: file.read, ...(file.readHead ? { readHead: file.readHead } : {}) });
  }
  if (!pages.length) throw new ImportError('Ninguna imagen de página del EPUB se puede leer.');
  if (opts.detectSpreads !== false) markSpreads(pages);

  // --- Sentido de lectura ---
  let readingDirection = opts.readingDirection;
  if (!readingDirection) {
    if (ppd === 'rtl' || /-rl$/.test(writingMode)) readingDirection = 'rtl';
    else if (ppd === 'ltr' || /-lr$/.test(writingMode)) readingDirection = 'ltr';
    else if (opts.defaultReadingDirection) readingDirection = opts.defaultReadingDirection;
    else {
      readingDirection = 'ltr';
      warnings.push('El EPUB no indica el sentido de lectura (page-progression-direction): se asume de izquierda a derecha. Para manga, usa --rtl.');
    }
  }

  // --- Índice ---
  const navItem = [...items.values()].find((i) => /\bnav\b/.test(i.props));
  const ncxItem = items.get(attr(spineEl ?? { name: '', attrs: {}, children: [] }, 'toc') ?? '') ?? [...items.values()].find((i) => i.type === 'application/x-dtbncx+xml');
  const toc = readToc(navItem ? await xml(navItem.href) : undefined, navItem?.href, ncxItem ? await xml(ncxItem.href) : undefined, ncxItem?.href);
  const leaves = toc.filter((t, i) => !(toc[i + 1] && toc[i + 1].depth > t.depth));
  if (leaves.length < toc.length) warnings.push('El índice del EPUB tiene varios niveles: Koma 0.1 no anida el índice y solo se conservan las entradas finales.');
  const located = leaves.map((t) => ({ ...t, page: firstPageOf.get(t.path) })).filter((t): t is TocEntry & { page: number } => t.page !== undefined);
  const starts = located.filter((t, i) => i === 0 || t.page > Math.max(...located.slice(0, i).map((x) => x.page)));
  const contents: ContentsEntry[] = [];
  const ids = new Set(pages.map((p) => p.id));
  const uniqueId = (s: string) => { let id = s; for (let n = 2; ids.has(id); n++) id = `${s}-${n}`; ids.add(id); return id; };
  starts.forEach((t, n) => {
    const end = n + 1 < starts.length ? starts[n + 1].page - 1 : pages.length - 1;
    const { type, number } = parseBookmark(t.title);
    const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
    contents.push({ id: uniqueId(type === 'cover' ? 'cover' : prefix && number ? `${prefix}-${number}` : `s${n + 1}`), type, ...(number ? { number } : {}), title: { [key]: t.title }, start: pages[t.page].id, end: pages[end].id });
  });
  if (located.length > starts.length) warnings.push(`${located.length - starts.length} entrada(s) del índice que empiezan en la misma página que otra o antes se omiten (S10).`);

  // --- Metadatos ---
  const title = opts.title ?? textOf(child(metadata, 'title')).trim();
  // Serie: EPUB 3 (belongs-to-collection + group-position) o Calibre (calibre:series + calibre:series_index).
  const coll = metas.find((m) => attr(m, 'property') === 'belongs-to-collection');
  const collId = coll ? attr(coll, 'id') : undefined;
  const refine = (p: string) => (collId ? textOf(metas.find((m) => attr(m, 'refines') === `#${collId}` && attr(m, 'property') === p)).trim() : '');
  const seriesName = opts.series ?? (textOf(coll).trim() || metaName('calibre:series'));
  const position = refine('group-position') || metaName('calibre:series_index');
  const num = position && Number.isFinite(Number(position)) ? String(Number(position)) : undefined;
  const unit: Unit | undefined = opts.unit ?? (num ? { type: 'volume', number: num } : undefined);
  const titleMap: LocalizedText | undefined = title ? { [key]: title } : undefined;
  // Catálogo (D26): dc:creator con su rol MARC (opf:role en EPUB 2, meta refines en EPUB 3), dc:description y dc:subject.
  const MARC: Record<string, string> = { aut: AUTHOR, art: 'art', ill: 'art', edt: 'editor', clr: 'colors', cov: 'cover', ctb: 'other', ant: 'original-work', aus: 'story', aui: 'other' };
  const creators: Creator[] = [];
  for (const c of childrenOf(metadata, 'creator')) {
    const id = attr(c, 'id');
    const refined = id ? textOf(metas.find((mm) => attr(mm, 'refines') === `#${id}` && attr(mm, 'property') === 'role')).trim() : '';
    const code = (attr(c, 'role') || refined || 'aut').toLowerCase();
    if (code === 'trl' || code === 'pbl' || code === 'bkp') continue; // traductor (va en la traducción), editorial, productor
    addCreator(creators, textOf(c), MARC[code] ?? 'other', 'und');
  }
  resolveAuthors(creators);
  const description = htmlText(textOf(child(metadata, 'description')));
  const catalog = classify(childrenOf(metadata, 'subject').map((x) => textOf(x).trim()).filter(Boolean), key);
  const translations: TranslationRef[] | undefined = lang ? [{ id: lang, lang, lettering: 'image' }] : undefined;
  const manifest: Manifest = {
    koma: '0.1',
    ...(opts.id ? { id: opts.id } : {}),
    metadata: {
      ...(titleMap ? { title: titleMap } : {}),
      ...(description ? { synopsis: { [key]: description } } : {}),
      ...(creators.length ? { creators } : {}),
      ...catalog,
      ...(seriesName || opts.seriesId ? { series: { ...(opts.seriesId ? { id: opts.seriesId } : {}), ...(seriesName ? { title: { [key]: seriesName } } : {}) } } : {}),
      ...(unit ? { unit } : {}),
      readingDirection,
      layout: 'paged',
    },
    ...(contents.length ? { contents } : {}),
    ...(translations ? { translations } : {}),
    pages,
  };

  // --- Avisos ---
  if (!fixedLayout) warnings.push('El EPUB no es de diseño fijo (rendition:layout pre-paginated): se importan sus imágenes como páginas; el texto, si lo hay, se pierde.');
  if (!ordered) warnings.push('Las páginas se renombran (images/000-…) para que el orden de los nombres coincida con el de lectura.');
  if (multiImage) warnings.push(`${multiImage} página(s) del EPUB con varias imágenes: cada imagen es una página.`);
  if (textPages) warnings.push(`${textPages} página(s) del EPUB con texto propio (no dentro de la imagen): el texto no se importa.`);
  if (textOnly) warnings.push(`${textOnly} página(s) del EPUB solo de texto (sin imagen) se omiten.`);
  if (svgOnly) warnings.push(`${svgOnly} página(s) sin imagen JPEG, PNG, WebP o GIF (dibujo SVG...) se omiten.`);
  if (dupes) warnings.push(`${dupes} página(s) que repiten una imagen ya usada se omiten (S6).`);
  if (missing) warnings.push(`${missing} página(s) o imágenes del EPUB que faltan o no se pueden leer se omiten.`);
  if (kccPanelView) warnings.push('El "Panel View" de Kindle que añade KCC es una rejilla fija de zoom (cuartos o mitades de página), no viñetas: no se importa.');
  if (navItem && [...walk((await xml(navItem.href)) ?? { name: '', attrs: {}, children: [] })].some((e) => e.name === 'nav' && /region-based/.test(attr(e, 'type') ?? ''))) {
    warnings.push('El EPUB trae navegación por regiones (EPUB Region-Based Navigation): todavía no se importa.');
  }
  return { manifest, files, warnings };
}
