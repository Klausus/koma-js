// Importador ACBF → Koma (spec, apéndice B). Admite un .acbf suelto (con imágenes en base64 o
// junto a él) o un CBZ/carpeta que contenga un .acbf. Universal: navegador y Node.
import { contains } from './geometry.ts';
import { ImportError, parseBookmark, resolvePath, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { probeImage } from './imagesize.ts';
import { addCreator, classify, mergeStoryAndArt, mergeTags } from './catalog.ts';
import { canonicalLang } from './lang.ts';
import type {
  ContentsEntry, LocalizedText, Manifest, Page, Panel, Shape, TextRegion, TranslationFile, TranslationRef, Unit,
} from './types.ts';
import { child, childrenOf, parseXml, textOf, type XmlElement } from './xml.ts';

/** Tipos de text-area de ACBF → kind de Koma (spec, apéndice B). */
const KIND: Record<string, string> = {
  speech: 'speech', thought: 'thought', commentary: 'caption', formal: 'caption', sign: 'sign', sound: 'sfx',
};

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const isHex = (c?: string) => !!c && /^#[0-9a-fA-F]{6}$/.test(c);

function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ''));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** "x,y x,y ..." en píxeles → puntos. */
function parsePoints(s?: string): [number, number][] {
  return (s ?? '').trim().split(/\s+/).map((p) => p.split(',').map(Number) as [number, number])
    .filter((p) => p.length === 2 && p.every(Number.isFinite));
}

/** Puntos en píxeles → forma normalizada (rect si son 4 puntos alineados con los ejes). */
function toShape(points: [number, number][], w: number, h: number, clamped: { n: number }): Shape | undefined {
  if (points.length < 3) return undefined;
  const norm = points.map(([x, y]) => {
    const nx = x / w, ny = y / h;
    const cx = Math.min(1, Math.max(0, nx)), cy = Math.min(1, Math.max(0, ny));
    if (cx !== nx || cy !== ny) clamped.n++;
    return [r4(cx), r4(cy)] as [number, number];
  });
  const xs = [...new Set(norm.map((p) => p[0]))], ys = [...new Set(norm.map((p) => p[1]))];
  if (norm.length === 4 && xs.length === 2 && ys.length === 2) {
    const x = Math.min(...xs), y = Math.min(...ys);
    const rw = r4(Math.max(...xs) - x), rh = r4(Math.max(...ys) - y);
    if (rw > 0 && rh > 0) return { type: 'rect', x, y, w: rw, h: rh };
  }
  return { type: 'polygon', points: norm };
}

function centroid(s: Shape): [number, number] {
  if (s.type === 'rect') return [s.x + s.w / 2, s.y + s.h / 2];
  if (s.type === 'ellipse') return [s.cx, s.cy];
  const n = s.points.length;
  return [s.points.reduce((a, p) => a + p[0], 0) / n, s.points.reduce((a, p) => a + p[1], 0) / n];
}

const personName = (a: XmlElement) =>
  [textOf(child(a, 'first-name')), textOf(child(a, 'middle-name')), textOf(child(a, 'last-name'))].map((t) => t.trim()).filter(Boolean).join(' ')
  || textOf(child(a, 'nickname')).trim();

export interface AcbfImportResult extends ImportResult {
  extra: { name: string; data: unknown }[];
}

/** Importa un libro ACBF. `input` contiene el .acbf y los ficheros que referencia (imágenes...). */
export async function importAcbf(input: InputFile[], opts: ImportOptions = {}): Promise<AcbfImportResult> {
  const warnings: string[] = [];
  const acbfFiles = input.filter((f) => /\.acbf$/i.test(f.name));
  if (!acbfFiles.length) throw new ImportError('No hay ningún fichero .acbf.');
  if (acbfFiles.length > 1) warnings.push(`Hay ${acbfFiles.length} ficheros .acbf; se usa «${acbfFiles[0].name}».`);
  const acbfFile = acbfFiles[0];
  const baseDir = acbfFile.name.includes('/') ? acbfFile.name.slice(0, acbfFile.name.lastIndexOf('/')) : '';
  const root = parseXml(new TextDecoder().decode(await acbfFile.read()));
  if (root.name !== 'ACBF') throw new ImportError(`«${acbfFile.name}» no es un documento ACBF.`);

  const meta = child(root, 'meta-data');
  const book = child(meta, 'book-info');
  const body = child(root, 'body');
  const byName = new Map(input.map((f) => [f.name, f]));
  const binaries = new Map(childrenOf(child(root, 'data'), 'binary').map((b) => [b.attrs.id, b]));
  const embedded: InputFile[] = [];

  // --- Imágenes ---
  // pageIndex numera las imágenes extraídas de base64 en el orden de las páginas, para que el orden
  // natural de los nombres coincida (lo que verá un lector de CBZ clásico, spec S12).
  const resolveImage = (href: string | undefined, pageIndex: number): InputFile | undefined => {
    if (!href) return undefined;
    if (href.startsWith('#')) {
      const bin = binaries.get(href.slice(1));
      if (!bin) { warnings.push(`Imagen «${href}» no encontrada en <data>.`); return undefined; }
      const ext = (bin.attrs['content-type'] ?? '').split('/')[1]?.replace('jpeg', 'jpg') ?? 'bin';
      const id = bin.attrs.id.replace(/[^\w.-]+/g, '_');
      let file = embedded.find((f) => f.name.endsWith(`-${/\.\w+$/.test(id) ? id : `${id}.${ext}`}`));
      if (!file) {
        const bytes = base64Bytes(textOf(bin));
        const name = `images/${String(pageIndex).padStart(3, '0')}-${/\.\w+$/.test(id) ? id : `${id}.${ext}`}`;
        file = { name, read: async () => bytes };
        embedded.push(file);
      }
      return file;
    }
    if (/^zip:/i.test(href)) href = href.slice(href.indexOf('!/') + 2);
    else if (/^[a-z][a-z0-9+.-]*:/i.test(href)) { warnings.push(`Imagen remota o absoluta «${href}» no admitida.`); return undefined; }
    const path = resolvePath(baseDir, decodeURIComponent(href));
    const f = path !== undefined ? byName.get(path) : undefined;
    if (!f) warnings.push(`Imagen «${href}» no encontrada.`);
    return f;
  };

  // --- Idiomas y traducciones ---
  const declared = childrenOf(child(book, 'languages'), 'text-layer').map((l) => ({
    lang: canonicalLang(l.attrs.lang ?? 'und'), show: (l.attrs.show ?? 'true').toLowerCase() !== 'false',
  }));
  const langs = new Map<string, { image: boolean; text: boolean }>();
  for (const d of declared) {
    const e = langs.get(d.lang) ?? { image: false, text: false };
    if (d.show) e.text = true; else e.image = true;
    langs.set(d.lang, e);
  }
  const pageEls = [...(child(book, 'coverpage') ? [child(book, 'coverpage')!] : []), ...childrenOf(body, 'page')];
  for (const p of pageEls) for (const l of childrenOf(p, 'text-layer')) {
    const lang = canonicalLang(l.attrs.lang ?? 'und');
    if (!langs.has(lang)) {
      warnings.push(`Capa de texto «${lang}» no declarada en <languages>: se trata como texto pintado por el lector.`);
      langs.set(lang, { image: false, text: true });
    }
  }
  if (!declared.length && langs.size) {
    const first = [...langs.keys()][0];
    langs.set(first, { image: true, text: false });
    warnings.push(`El ACBF no declara <languages>: se asume que «${first}» está rotulado en las imágenes.`);
  }
  let imageLang: string | undefined;
  const refs: TranslationRef[] = [];
  for (const [lang, e] of langs) {
    let lettering: 'image' | 'text' = e.image ? 'image' : 'text';
    if (lettering === 'image' && imageLang) {
      warnings.push(`Más de un idioma rotulado en la imagen («${imageLang}» y «${lang}»): «${lang}» pasa a texto (spec S4).`);
      lettering = 'text';
    }
    if (lettering === 'image') {
      imageLang = lang;
      if (e.text) warnings.push(`«${lang}» está declarado a la vez como rotulado en la imagen (show="False") y como texto (show="True") sobre la misma capa: se importa una sola traducción, rotulada en la imagen.`);
    }
    refs.push({ id: lang, lang, lettering, href: `koma/${lang}.json` });
  }

  // --- Páginas, viñetas y regiones ---
  const pages: Page[] = [];
  const texts = new Map<string, Record<string, string>>(refs.map((r) => [r.id, {}]));
  const pageTitles: { pageId: string; titles: LocalizedText }[] = [];
  const clamped = { n: 0 };
  let markup = 0, references = 0, jumps = 0, transitions = 0;
  const bodyBg = body?.attrs.bgcolor;

  for (const [k, pe] of pageEls.entries()) {
    const imgFile = resolveImage(child(pe, 'image')?.attrs.href, k);
    if (!imgFile) { warnings.push(`Página ${k + 1} sin imagen utilizable; se omite.`); continue; }
    const info = await probeImage(imgFile);
    if (!info) { warnings.push(`«${imgFile.name}» no es una imagen válida; se omite la página.`); continue; }
    // La portada es p0, así el índice puede usar el id "cover" (los ids son únicos, S1).
    const pid = k === 0 && pe.name === 'coverpage' ? 'p0' : `p${pages.length + (pageEls[0]?.name === 'coverpage' ? 0 : 1)}`;
    const page: Page = { id: pid, image: imgFile.name, width: info.width, height: info.height };
    if (pe.attrs.transition) transitions++;

    const panels: Panel[] = [];
    for (const fr of childrenOf(pe, 'frame')) {
      const shape = toShape(parsePoints(fr.attrs.points), info.width, info.height, clamped);
      if (shape) panels.push({ id: `${pid}-v${panels.length + 1}`, shape });
    }
    jumps += childrenOf(pe, 'jump').length;

    const regions: (TextRegion & { key: string })[] = [];
    for (const layer of childrenOf(pe, 'text-layer')) {
      const lang = canonicalLang(layer.attrs.lang ?? 'und');
      for (const ta of childrenOf(layer, 'text-area')) {
        const key = (ta.attrs.points ?? '').trim().replace(/\s+/g, ' ');
        let region = regions.find((r) => r.key === key);
        if (!region) {
          const shape = toShape(parsePoints(ta.attrs.points), info.width, info.height, clamped);
          if (!shape) continue;
          const type = ta.attrs.type ?? 'speech';
          const bg = [ta.attrs.bgcolor, layer.attrs.bgcolor, pe.attrs.bgcolor, bodyBg].find(isHex);
          const style: TextRegion['style'] = {};
          if ((ta.attrs.transparent ?? '').toLowerCase() === 'true') style.background = 'none';
          else if (bg) style.background = bg.toUpperCase();
          if ((ta.attrs.inverted ?? '').toLowerCase() === 'true') { style.color = '#FFFFFF'; style.background ??= '#000000'; }
          const [cx, cy] = centroid(shape);
          const panel = panels.find((p) => contains(p.shape, cx, cy));
          region = {
            key, id: `${pid}-t${regions.length + 1}`, kind: KIND[type] ?? `x-acbf-${type.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`, shape,
            ...(panel ? { panel: panel.id } : {}),
            ...(Number(ta.attrs['text-rotation']) ? { rotation: Number(ta.attrs['text-rotation']) } : {}),
            ...(Object.keys(style).length ? { style } : {}),
          };
          regions.push(region);
        }
        const paras = childrenOf(ta, 'p');
        if (paras.some((p) => p.children.some((c) => typeof c !== 'string'))) markup++;
        references += paras.reduce((n, p) => n + childrenOf(p, 'a').length, 0);
        const t = paras.map((p) => textOf(p).replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
        if (t && texts.has(lang)) texts.get(lang)![region.id] = t;
      }
    }
    if (panels.length) page.panels = panels;
    if (regions.length) page.texts = regions.map(({ key: _k, ...r }) => r);
    const titles: LocalizedText = {};
    for (const t of childrenOf(pe, 'title')) titles[canonicalLang(t.attrs.lang ?? 'und')] = textOf(t).trim();
    if (Object.keys(titles).length) pageTitles.push({ pageId: pid, titles });
    pages.push(page);
  }
  if (!pages.length) throw new ImportError('Ninguna página del ACBF tiene una imagen utilizable.');

  // --- Índice a partir de los títulos de página ---
  const contents: ContentsEntry[] = [];
  const ids = new Set(pages.flatMap((p) => [p.id, ...(p.panels ?? []).map((v) => v.id), ...(p.texts ?? []).map((t) => t.id)]));
  const uniqueId = (b: string) => { let id = b; for (let n = 2; ids.has(id); n++) id = `${b}-${n}`; ids.add(id); return id; };
  const index = new Map(pages.map((p, i) => [p.id, i]));
  if (pageTitles.length) {
    const firstTitled = index.get(pageTitles[0].pageId)!;
    if (pages[0].id === 'p0' && firstTitled > 0) contents.push({ id: uniqueId('cover'), type: 'cover', start: 'p0', end: 'p0' });
    pageTitles.forEach((t, n) => {
      const start = index.get(t.pageId)!;
      const end = n + 1 < pageTitles.length ? index.get(pageTitles[n + 1].pageId)! - 1 : pages.length - 1;
      const main = t.titles[imageLang ?? ''] ?? Object.values(t.titles)[0];
      const { type, number } = parseBookmark(main);
      const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
      contents.push({
        id: uniqueId(prefix && number ? `${prefix}-${number}` : `s${n + 1}`), type, ...(number ? { number } : {}),
        title: t.titles, start: pages[start].id, end: pages[end].id,
      });
    });
  }

  // --- Metadatos ---
  const bookTitle: LocalizedText = {};
  for (const t of childrenOf(book, 'book-title')) bookTitle[canonicalLang(t.attrs.lang ?? imageLang ?? 'und')] = textOf(t).trim();
  const seq = child(book, 'sequence');
  const seqLang = canonicalLang(seq?.attrs.lang ?? imageLang ?? 'und');
  const seqNumber = textOf(seq).trim();
  const unit: Unit | undefined = opts.unit
    ?? (seq?.attrs.volume ? { type: 'volume', number: seq.attrs.volume } : seqNumber ? { type: 'issue', number: seqNumber } : undefined);
  const rdTag = textOf(child(book, 'reading-direction')).trim().toUpperCase(); // etiqueta no estándar del editor ACBF 3.0
  const readingDirection = opts.readingDirection ?? (rdTag === 'RTL' ? 'rtl' : 'ltr');
  if (opts.title) bookTitle[imageLang ?? 'und'] = opts.title;

  const translators = new Map<string, string[]>();
  for (const a of childrenOf(book, 'author')) {
    if (a.attrs.activity !== 'Translator') continue;
    const lang = canonicalLang(a.attrs.lang ?? 'und');
    translators.set(lang, [...(translators.get(lang) ?? []), personName(a)]);
  }

  // Catálogo (D26): autoría por actividad, sinopsis (annotation) por idioma, géneros y palabras clave.
  const ACTIVITY: Record<string, string> = {
    Writer: 'story', Adapter: 'story', Artist: 'art', Penciller: 'pencils', Inker: 'inks', Colorist: 'colors', Letterer: 'letters',
    CoverArtist: 'cover', Editor: 'editor', 'Assistant Editor': 'editor', Photographer: 'other', Other: 'other',
  };
  const creators: import('./types.ts').Creator[] = [];
  for (const a of childrenOf(book, 'author')) {
    const act = a.attrs.activity ?? 'Writer';
    if (act === 'Translator') continue; // va en la procedencia de la traducción
    addCreator(creators, personName(a), ACTIVITY[act] ?? 'other', 'und');
  }
  mergeStoryAndArt(creators);
  const synopsis: LocalizedText = {};
  for (const an of childrenOf(book, 'annotation')) {
    const t = childrenOf(an, 'p').map((p) => textOf(p).replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
    if (t) synopsis[canonicalLang(an.attrs.lang ?? imageLang ?? 'und')] = t;
  }
  const ACBF_GENRE: Record<string, string> = {
    science_fiction: 'science-fiction', fantasy: 'fantasy', adventure: 'adventure', horror: 'horror', mystery: 'mystery', crime: 'crime',
    military: 'war', real_life: 'slice-of-life', superhero: 'superhero', humor: 'comedy', western: 'western', sports: 'sports',
    history: 'historical', biography: 'biography', education: 'non-fiction', romance: 'romance', 'non-fiction': 'non-fiction', other: 'other',
  };
  const genreSet = new Set<string>(), categorySet = new Set<string>(), freeGenres: string[] = [];
  for (const g of childrenOf(book, 'genre')) {
    const id = textOf(g).trim();
    if (ACBF_GENRE[id]) genreSet.add(ACBF_GENRE[id]);
    else if (id === 'manga') categorySet.add('manga');
    else if (id) freeGenres.push(id.replace(/_/g, ' '));
  }
  let tags: import('./types.ts').LocalizedList | undefined = freeGenres.length ? { en: freeGenres } : undefined;
  for (const k of childrenOf(book, 'keywords')) {
    const c = classify(textOf(k).split(/[,;]/).map((x) => x.trim()).filter(Boolean), k.attrs.lang ?? imageLang ?? 'und');
    for (const g of c.genres ?? []) genreSet.add(g);
    for (const g of c.categories ?? []) categorySet.add(g);
    tags = mergeTags(tags, c.tags);
  }

  const manifest: Manifest = {
    koma: '0.1',
    ...(opts.id ? { id: opts.id } : {}),
    metadata: {
      ...(Object.keys(bookTitle).length ? { title: bookTitle } : {}),
      ...(Object.keys(synopsis).length ? { synopsis } : {}),
      ...(creators.length ? { creators } : {}),
      ...(categorySet.size ? { categories: [...categorySet] } : {}),
      ...(genreSet.size ? { genres: [...genreSet] } : {}),
      ...(tags ? { tags } : {}),
      ...(seq?.attrs.title || opts.series ? { series: { title: { [seqLang]: opts.series ?? seq!.attrs.title } } } : {}),
      ...(unit ? { unit } : {}),
      readingDirection,
      layout: 'paged',
    },
    ...(contents.length ? { contents } : {}),
    ...(refs.length ? { translations: refs } : {}),
    pages,
  };

  const extra = refs.map((r) => {
    const by = translators.get(r.lang)?.join(', ');
    const file: TranslationFile = {
      koma: '0.1', id: r.id, lang: r.lang,
      source: r.lettering === 'image' && !by ? { type: 'original' } : { type: 'human', ...(by ? { by } : {}), ...(imageLang && imageLang !== r.lang ? { from: imageLang } : {}) },
      ...(bookTitle[r.lang] ? { title: bookTitle[r.lang] } : {}),
      texts: texts.get(r.id) ?? {},
    };
    return { name: r.href!, data: file };
  });

  // --- Avisos de lo que Koma 0.1 todavía no recoge ---
  if (markup) warnings.push(`${markup} zona(s) de texto con marcado interno (énfasis, negrita, enlaces): se importa como texto plano (la extensión rich-text está en la hoja de ruta).`);
  if (references) warnings.push(`${references} enlace(s) a notas (<references>) no se importan (extensión notes, futura).`);
  if (jumps) warnings.push(`${jumps} salto(s) (<jump>) no se importan (extensión branching, futura).`);
  if (transitions) warnings.push(`${transitions} transición(es) de página no se importan (extensión motion, futura).`);
  if (clamped.n) warnings.push(`${clamped.n} punto(s) de viñetas o textos fuera de la imagen se han ajustado al borde.`);
  if (child(root, 'style')) warnings.push('La hoja de estilo CSS de ACBF no se importa: en Koma el lector decide la tipografía (spec §4.7).');

  // Ficheros del CBZ: los de la entrada (imágenes, fuentes...) más las imágenes que estaban en base64.
  // El .acbf se conserva para los visores ACBF, salvo que lleve las imágenes incrustadas (duplicaría el peso).
  let files = input.filter((f) => !/(^|\/)(\.DS_Store|Thumbs\.db)$/i.test(f.name) && !f.name.startsWith('__MACOSX/'));
  if (embedded.length) {
    files = files.filter((f) => f !== acbfFile);
    warnings.push(`${embedded.length} imagen(es) incrustada(s) en base64 se extraen como ficheros; el .acbf original no se incluye para no duplicar su peso.`);
  }
  return { manifest, files: [...files, ...embedded], warnings, extra };
}
