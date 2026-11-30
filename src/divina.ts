// Importador Divina → Koma (spec, apéndice B). Divina es un perfil del Readium Web Publication
// Manifest (manifest.json); las viñetas y bocadillos van en documentos Guided Navigation aparte.
// Admite una carpeta, un .divina o un CBZ con el manifest.json. Universal: navegador y Node.
import { isSafePath } from './book.ts';
import { contains } from './geometry.ts';
import { ImportError, isJunk, markSpreads, parseBookmark, resolvePath, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { probeImage } from './imagesize.ts';
import { addCreator, AUTHOR, classify, htmlText, resolveAuthors } from './catalog.ts';
import { canonicalLang } from './lang.ts';
import type { ContentsEntry, LocalizedText, Manifest, Page, Panel, Shape, TextRegion, TranslationFile, TranslationRef, Unit } from './types.ts';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const natural = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
const dirOf = (name: string) => (name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '');

const GUIDED_TYPE = 'application/guided-navigation+json';

/** Roles de Guided Navigation que son texto → kind de Koma. */
const TEXT_KIND: Record<string, string> = {
  bubble: 'speech', speechBubble: 'speech', shoutBubble: 'shout', thoughtBubble: 'thought', whisperBubble: 'whisper',
  sound: 'sfx', caption: 'caption',
};
const STRUCTURE_ROLES = new Set(['panel', 'panelGroup', 'image', 'figure', 'cover', 'chapter', 'section']);

/** rel del índice de Divina → type de contents (los que Koma no tiene se marcan con x-). */
const TOC_TYPE: Record<string, string> = { chapter: 'chapter', episode: 'episode', cover: 'cover' };

/** ¿Es un manifiesto Divina? (conformsTo con el perfil, o el tipo application/divina+json en links). */
export function isDivinaManifest(data: unknown): boolean {
  if (!isObj(data) || !Array.isArray(data.readingOrder)) return false;
  const md = isObj(data.metadata) ? data.metadata : {};
  return arr(md.conformsTo).some((c) => typeof c === 'string' && c.includes('/profiles/divina'))
    || arr(data.links).some((l) => isObj(l) && l.type === 'application/divina+json');
}

/** Busca el manifest.json de Divina (el menos profundo). */
export async function findDivinaManifest(input: InputFile[]): Promise<InputFile | undefined> {
  const candidates = input.filter((f) => /(^|\/)manifest\.json$/i.test(f.name) && !isJunk(f.name))
    .sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  for (const f of candidates) {
    try {
      if (isDivinaManifest(JSON.parse(new TextDecoder().decode(await f.read())))) return f;
    } catch { /* no es JSON: no es Divina */ }
  }
  return undefined;
}

/** Texto localizado de RWPM ("texto" o { "fr": "...", "en": "..." }). */
function localized(v: unknown, lang: string): LocalizedText | undefined {
  if (typeof v === 'string') return v.trim() ? { [lang]: v.trim() } : undefined;
  if (!isObj(v)) return undefined;
  const out: LocalizedText = {};
  for (const [k, t] of Object.entries(v)) if (typeof t === 'string' && t.trim()) out[canonicalLang(k)] = t.trim();
  return Object.keys(out).length ? out : undefined;
}

/** Nombres de contribuidores de RWPM: "Nombre", { name }, o una lista. */
const names = (v: unknown): string[] =>
  arr(v).flatMap((c) => (typeof c === 'string' ? [c] : isObj(c) ? Object.values(localized(c.name, 'und') ?? {}).slice(0, 1) : []))
    .map((s) => s.trim()).filter(Boolean);

/** Enlace → ruta dentro del archivo y fragmento. undefined si es remoto o se sale del archivo. */
function splitHref(href: string, base: string): { path: string; frag: string } | undefined {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('/')) return undefined;
  const hash = href.indexOf('#');
  const raw = hash < 0 ? href : href.slice(0, hash);
  let path: string | undefined;
  try { path = resolvePath(base, decodeURIComponent(raw)); } catch { path = resolvePath(base, raw); }
  return path === undefined ? undefined : { path, frag: hash < 0 ? '' : href.slice(hash + 1) };
}

/**
 * Fragmento espacial de Media Fragments (#xywh=x,y,w,h, pixel: o percent:) → rectángulo normalizado,
 * recortado a la imagen. undefined si no hay fragmento válido.
 */
export function parseXywh(frag: string, width: number, height: number, clamped?: { n: number }): Shape | undefined {
  const m = /(?:^|&)xywh=(?:(pixel|percent):)?(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)(?:&|$)/i.exec(decodeURIComponent(frag));
  if (!m) return undefined;
  const [x, y, w, h] = m.slice(2).map(Number);
  const [sx, sy] = (m[1] ?? 'pixel').toLowerCase() === 'percent' ? [100, 100] : [width, height];
  const x0 = x / sx, y0 = y / sy, x1 = (x + w) / sx, y1 = (y + h) / sy;
  const c = (v: number) => Math.min(1, Math.max(0, v));
  if (clamped && (c(x0) !== x0 || c(y0) !== y0 || c(x1) !== x1 || c(y1) !== y1)) clamped.n++;
  const rx = r4(c(x0)), ry = r4(c(y0));
  const rw = r4(r4(c(x1)) - rx), rh = r4(r4(c(y1)) - ry);
  return rw > 0 && rh > 0 ? { type: 'rect', x: rx, y: ry, w: rw, h: rh } : undefined;
}

function centroid(s: Shape): [number, number] {
  if (s.type === 'rect') return [s.x + s.w / 2, s.y + s.h / 2];
  if (s.type === 'ellipse') return [s.cx, s.cy];
  const n = s.points.length;
  return [s.points.reduce((a, p) => a + p[0], 0) / n, s.points.reduce((a, p) => a + p[1], 0) / n];
}

/** Texto de un objeto de Guided Navigation: "texto" o { plain, ssml, language }. */
function guidedText(v: unknown): { text: string; lang?: string } | undefined {
  if (typeof v === 'string') return v.trim() ? { text: v.trim() } : undefined;
  if (!isObj(v)) return undefined;
  const text = str(v.plain) ?? str(typeof v.ssml === 'string' ? v.ssml.replace(/<[^>]*>/g, '') : undefined);
  return text ? { text, lang: str(v.language) } : undefined;
}

export interface DivinaImportResult extends ImportResult {
  extra: { name: string; data: unknown }[];
}

interface PageBuild { page: Page; file: InputFile; path: string; panels: Panel[]; regions: (TextRegion & { key: string })[] }

/** Importa una publicación Divina. `input` contiene el manifest.json y los ficheros que referencia. */
export async function importDivina(input: InputFile[], opts: ImportOptions = {}): Promise<DivinaImportResult> {
  const warnings: string[] = [];
  if (input.some((f) => f.name === 'koma.json')) throw new ImportError('El archivo ya tiene koma.json: ya es un archivo Koma.');
  const manifestFile = await findDivinaManifest(input);
  if (!manifestFile) throw new ImportError('No hay ningún manifest.json de Divina.');
  const rwpm = JSON.parse(new TextDecoder().decode(await manifestFile.read())) as Obj;
  const base = dirOf(manifestFile.name);
  const md: Obj = isObj(rwpm.metadata) ? rwpm.metadata : {};
  const byName = new Map(input.map((f) => [f.name, f]));

  const declaredLang = str(arr(md.language)[0]);
  if (declaredLang && canonicalLang(declaredLang) !== declaredLang) warnings.push(`Idioma «${declaredLang}» corregido a «${canonicalLang(declaredLang)}».`);
  let imageLang = opts.lang ? canonicalLang(opts.lang) : declaredLang ? canonicalLang(declaredLang) : undefined;

  // --- Presentación ---
  const rp = str(md.readingProgression);
  const presentation = isObj(md.presentation) ? md.presentation : {};
  // Campos de presentación que Koma no usa (el lector decide encaje, recorte, márgenes...).
  const ignored = new Set<string>(Object.keys(presentation).filter((k) => k !== 'continuous').map((k) => `presentation.${k}`));
  const layout = md.layout === 'scrolled' || presentation.continuous === true || rp === 'ttb' ? 'scrolled' : 'paged';
  if (rp === 'btt') warnings.push('readingProgression "btt" (de abajo arriba) no existe en Koma: se lee de izquierda a derecha.');
  const readingDirection = opts.readingDirection ?? (rp === 'rtl' ? 'rtl' : 'ltr');

  // --- Páginas ---
  const builds: PageBuild[] = [];
  const guidedDocs = new Set<string>();
  const addGuided = (l: unknown, b: string) => {
    if (!isObj(l) || l.type !== GUIDED_TYPE || typeof l.href !== 'string') return false;
    const ref = splitHref(l.href, b);
    if (ref) guidedDocs.add(ref.path);
    return true;
  };
  for (const l of arr(rwpm.links)) addGuided(l, base);
  let remote = 0, nonImage = 0, sizeMismatch = 0, transitions = 0, alternates = 0, duplicates = 0;
  const seen = new Set<string>();
  const ro = arr(rwpm.readingOrder).filter(isObj);
  const hasCover = ro[0]?.rel === 'cover' || arr(ro[0]?.rel).includes('cover');
  for (const [k, item] of ro.entries()) {
    const href = str(item.href);
    const ref = href ? splitHref(href, base) : undefined;
    if (!ref) { remote++; continue; }
    const type = str(item.type);
    if (type && !type.startsWith('image/')) { nonImage++; continue; }
    if (seen.has(ref.path)) { duplicates++; continue; }
    const file = byName.get(ref.path);
    if (!file) { warnings.push(`Página «${href}» no encontrada; se omite.`); continue; }
    const info = await probeImage(file);
    if (!info) { warnings.push(`«${file.name}» no es una imagen de página válida; se omite.`); continue; }
    seen.add(ref.path);
    const dw = Number(item.width), dh = Number(item.height);
    if ((item.width !== undefined && dw !== info.width) || (item.height !== undefined && dh !== info.height)) sizeMismatch++;
    const pid = k === 0 && hasCover ? 'p0' : `p${builds.length + (hasCover ? 0 : 1)}`;
    const page: Page = { id: pid, image: ref.path, width: info.width, height: info.height };
    const props = isObj(item.properties) ? item.properties : {};
    if (layout === 'paged') {
      if (props.page === 'left' || props.page === 'right' || props.page === 'center') page.side = props.page;
    }
    if (props.transitionForward || props.transitionBackward) transitions++;
    for (const k of Object.keys(props)) if (!['page', 'transitionForward', 'transitionBackward'].includes(k)) ignored.add(`properties.${k}`);
    for (const alt of arr(item.alternate)) if (!addGuided(alt, base)) alternates++;
    builds.push({ page, file, path: ref.path, panels: [], regions: [] });
  }
  if (!builds.length) throw new ImportError('Ninguna página del readingOrder es una imagen utilizable del archivo.');
  if (layout === 'paged' && opts.detectSpreads !== false) markSpreads(builds.map((b) => b.page));
  const byPath = new Map(builds.map((b) => [b.path, b]));

  // --- Guided Navigation: viñetas y regiones de texto ---
  const texts = new Map<string, Record<string, string>>();
  const clamped = { n: 0 };
  let unplaced = 0, badRefs = 0, descriptions = 0, media = 0, characters = 0, panelTexts = 0;
  const unknownRoles = new Set<string>();
  const setText = (lang: string, id: string, t: string) => {
    if (!texts.has(lang)) texts.set(lang, {});
    texts.get(lang)![id] = t;
  };
  const walk = (objs: unknown[], docBase: string, parent?: { b: PageBuild; id: string }) => {
    for (const o of objs) {
      if (!isObj(o)) continue;
      const roles = arr(o.role).filter((r): r is string => typeof r === 'string');
      for (const r of roles) if (!TEXT_KIND[r] && !STRUCTURE_ROLES.has(r)) unknownRoles.add(r);
      if (o.description !== undefined) descriptions++;
      if (o.character !== undefined) characters++;
      if (o.audioref !== undefined || o.videoref !== undefined) media++;
      const ref = typeof o.imgref === 'string' ? splitHref(o.imgref, docBase) : undefined;
      const b = ref ? byPath.get(ref.path) : undefined;
      if (typeof o.imgref === 'string' && !b) badRefs++;
      const textRole = roles.map((r) => TEXT_KIND[r]).find(Boolean);
      const t = guidedText(o.text);
      const children = arr(o.children);
      const isText = !!textRole || (!!t && !roles.length && !children.length);
      let ctx = parent;
      if (isText) {
        const shape = b && ref ? parseXywh(ref.frag, b.page.width, b.page.height, clamped) : undefined;
        if (!b || !shape) { if (t) unplaced++; }
        else {
          const kind = textRole ?? 'other';
          const key = `${kind} ${JSON.stringify(shape)}`;
          let region = b.regions.find((r) => r.key === key);
          if (!region) {
            const [cx, cy] = centroid(shape);
            const panel = parent?.b === b ? parent.id : b.panels.find((p) => contains(p.shape, cx, cy))?.id;
            region = { key, id: `${b.page.id}-t${b.regions.length + 1}`, kind, shape, ...(panel ? { panel } : {}) };
            b.regions.push(region);
          }
          if (t) {
            const lang = canonicalLang(t.lang ?? imageLang ?? 'und');
            imageLang ??= lang;
            setText(lang, region.id, t.text);
          }
        }
      } else if (b && ref) {
        const shape = parseXywh(ref.frag, b.page.width, b.page.height, clamped);
        if (shape) {
          const id = `${b.page.id}-v${b.panels.length + 1}`;
          b.panels.push({ id, shape });
          ctx = { b, id };
          if (t) panelTexts++;
        }
      }
      walk(children, docBase, ctx);
    }
  };
  for (const path of guidedDocs) {
    const f = byName.get(path);
    if (!f) { warnings.push(`Documento Guided Navigation «${path}» no encontrado.`); continue; }
    let doc: unknown;
    try { doc = JSON.parse(new TextDecoder().decode(await f.read())); } catch { warnings.push(`«${path}» no es JSON válido; se ignora.`); continue; }
    if (!isObj(doc) || !Array.isArray(doc.guided)) { warnings.push(`«${path}» no tiene "guided"; se ignora.`); continue; }
    walk(doc.guided, dirOf(path));
  }

  // --- Traducciones: el idioma de las imágenes, rotulado; los demás, texto pintado por el lector ---
  const regionCount = builds.reduce((n, b) => n + b.regions.length, 0);
  const langs = [...new Set([...(imageLang ? [imageLang] : []), ...texts.keys()])];
  const translators = names(md.translator);
  const bookTitle = localized(md.title, imageLang ?? 'und') ?? {};
  if (opts.title) bookTitle[imageLang ?? 'und'] = opts.title;
  const refs: TranslationRef[] = langs.map((lang) => ({
    id: lang, lang, lettering: lang === imageLang ? 'image' : 'text',
    // Fichero de traducción si hay textos, o para guardar quién tradujo la edición rotulada.
    ...(regionCount || (lang === imageLang && translators.length) ? { href: `koma/${lang}.json` } : {}),
  }));
  const extra = refs.filter((r) => r.href).map((r) => {
    const by = r.lettering === 'image' ? translators.join(', ') : '';
    const file: TranslationFile = {
      koma: '0.1', id: r.id, lang: r.lang,
      ...(r.lettering === 'image' ? { source: by ? { type: 'human' as const, by } : { type: 'original' as const } } : {}),
      ...(bookTitle[r.lang] ? { title: bookTitle[r.lang] } : {}),
      texts: texts.get(r.id) ?? {},
    };
    return { name: r.href!, data: file };
  });

  // --- Nombres de fichero: se conservan si su orden natural ya es el de lectura (S12); si no, se numeran ---
  const paths = builds.map((b) => b.path);
  const ordered = paths.every((p, i) => i === 0 || natural(paths[i - 1], p) < 0) && paths.every((p) => isSafePath(p));
  const pad = Math.max(3, String(builds.length).length);
  const files: InputFile[] = builds.map((b, i) => {
    const name = ordered ? b.path : `images/${String(i).padStart(pad, '0')}-${b.path.split('/').pop()}`;
    b.page.image = name;
    return { name, read: b.file.read };
  });
  if (!ordered) warnings.push('Las páginas se renombran (images/000-…) para que el orden de los nombres coincida con el de lectura en cualquier lector de CBZ.');

  // --- Índice (toc) ---
  const pageOf = (href: unknown) => {
    const ref = typeof href === 'string' ? splitHref(href, base) : undefined;
    return ref ? byPath.get(ref.path) : undefined;
  };
  const leaves: { b: PageBuild; title?: LocalizedText; rel?: string }[] = [];
  let nested = 0, badToc = 0;
  const flatten = (entries: unknown[]) => {
    for (const e of entries) {
      if (!isObj(e)) continue;
      const kids = arr(e.children);
      if (kids.length) { nested++; flatten(kids); continue; }
      const b = pageOf(e.href);
      if (!b) { badToc++; continue; }
      leaves.push({ b, title: localized(e.title, imageLang ?? 'und'), rel: str(arr(e.rel)[0]) });
    }
  };
  flatten(arr(rwpm.toc));
  const contents: ContentsEntry[] = [];
  const index = new Map(builds.map((b, i) => [b, i]));
  const ids = new Set(builds.flatMap((b) => [b.page.id, ...b.panels.map((p) => p.id), ...b.regions.map((r) => r.id)]));
  const uniqueId = (s: string) => { let id = s; for (let n = 2; ids.has(id); n++) id = `${s}-${n}`; ids.add(id); return id; };
  const starts = leaves.filter((l, i) => i === 0 || index.get(l.b)! > index.get(leaves[i - 1].b)!);
  if (starts.length < leaves.length) warnings.push(`${leaves.length - starts.length} entrada(s) del índice empiezan en la misma página que la anterior o antes; se omiten (Koma no admite rangos solapados, S10).`);
  starts.forEach((l, n) => {
    const start = index.get(l.b)!;
    const end = n + 1 < starts.length ? index.get(starts[n + 1].b)! - 1 : builds.length - 1;
    const main = l.title ? (l.title[imageLang ?? ''] ?? Object.values(l.title)[0]) : '';
    const guess = parseBookmark(main);
    const type = (l.rel && (TOC_TYPE[l.rel] ?? `x-${l.rel.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`)) ?? guess.type;
    const number = guess.number;
    const prefix = type === 'episode' ? 'ep' : type === 'chapter' ? 'ch' : null;
    contents.push({
      id: uniqueId(type === 'cover' ? 'cover' : prefix && number ? `${prefix}-${number}` : `s${n + 1}`), type,
      ...(number ? { number } : {}), ...(l.title ? { title: l.title } : {}),
      start: builds[start].page.id, end: builds[end].page.id,
    });
  });

  // --- Metadatos ---
  const series = arr(isObj(md.belongsTo) ? md.belongsTo.series : undefined)[0];
  const seriesTitle = opts.series ? { [imageLang ?? 'und']: opts.series } : localized(isObj(series) ? series.name : series, imageLang ?? 'und');
  const position = isObj(series) && (typeof series.position === 'number' || typeof series.position === 'string') ? String(series.position) : undefined;
  const unit: Unit | undefined = opts.unit ?? (position ? { type: layout === 'scrolled' ? 'episode' : 'issue', number: position } : undefined);
  const identifier = opts.id ?? str(md.identifier);

  // Catálogo (D26): contribuidores de RWPM por rol, description y subject.
  const creators: import('./types.ts').Creator[] = [];
  const RWPM_ROLES: [string, string][] = [['author', AUTHOR], ['writer', 'story'], ['artist', 'art'], ['illustrator', 'art'], ['penciler', 'pencils'], ['inker', 'inks'], ['colorist', 'colors'], ['letterer', 'letters'], ['editor', 'editor'], ['contributor', 'other']];
  for (const [field, role] of RWPM_ROLES) for (const n of names(md[field])) addCreator(creators, n, role, 'und');
  resolveAuthors(creators);
  const description = typeof md.description === 'string' ? htmlText(md.description) : '';
  const subjects = arr(md.subject).flatMap((x) => (typeof x === 'string' ? [x] : isObj(x) ? Object.values(localized(x.name, 'und') ?? {}).slice(0, 1) : []));
  const catalog = classify(subjects, imageLang ?? 'und');

  const pages = builds.map((b) => ({
    ...b.page,
    ...(b.panels.length ? { panels: b.panels } : {}),
    ...(b.regions.length ? { texts: b.regions.map(({ key: _k, ...r }) => r) } : {}),
  }));
  const manifest: Manifest = {
    koma: '0.1',
    ...(identifier ? { id: identifier } : {}),
    metadata: {
      ...(Object.keys(bookTitle).length ? { title: bookTitle } : {}),
      ...(description ? { synopsis: { [imageLang ?? 'und']: description } } : {}),
      ...(creators.length ? { creators } : {}),
      ...catalog,
      ...(seriesTitle ? { series: { title: seriesTitle } } : {}),
      ...(unit ? { unit } : {}),
      readingDirection,
      layout,
    },
    ...(contents.length ? { contents } : {}),
    ...(refs.length ? { translations: refs } : {}),
    pages,
  };

  // --- Avisos de lo que no se importa ---
  if (ignored.size) warnings.push(`Campos de presentación del reproductor que Koma no usa (el lector decide cómo encajar la página): ${[...ignored].sort().join(', ')}.`);
  if (remote) warnings.push(`${remote} página(s) remotas o fuera del archivo no se importan (Koma es un archivo autocontenido).`);
  if (nonImage) warnings.push(`${nonImage} recurso(s) del readingOrder que no son imágenes (vídeo...) no se importan.`);
  if (duplicates) warnings.push(`${duplicates} página(s) repetidas en el readingOrder se omiten (S6).`);
  if (sizeMismatch) warnings.push(`${sizeMismatch} página(s) con width/height distintos del tamaño real de la imagen: se usa el real.`);
  if (alternates) warnings.push(`${alternates} imagen(es) alternativas (idioma, formato, resolución) no se importan (extensión variants, futura).`);
  if (transitions) warnings.push(`${transitions} transición(es) de página no se importan (extensión motion, futura).`);
  if (unplaced) warnings.push(`${unplaced} texto(s) de Guided Navigation sin región en la página (sin imgref con #xywh): no se importan, porque en Koma cada texto necesita su forma.`);
  if (panelTexts) warnings.push(`${panelTexts} viñeta(s) con texto propio (equivalente textual): no se importa.`);
  if (descriptions) warnings.push(`${descriptions} descripción(es) de accesibilidad no se importan (Koma 0.1 no tiene descripciones).`);
  if (characters) warnings.push(`${characters} lista(s) de personajes (character) no se importan.`);
  if (media) warnings.push(`${media} referencia(s) a audio o vídeo no se importan (extensión audio, futura).`);
  if (badRefs) warnings.push(`${badRefs} imgref de Guided Navigation no apuntan a ninguna página del readingOrder.`);
  if (unknownRoles.size) warnings.push(`Roles de Guided Navigation no reconocidos (se tratan como estructura): ${[...unknownRoles].join(', ')}.`);
  if (clamped.n) warnings.push(`${clamped.n} región(es) que se salían de la imagen se han recortado al borde.`);
  if (nested) warnings.push(`El índice tiene ${nested} nivel(es) con subentradas (tomos, temporadas...): Koma 0.1 no anida el índice y solo se conservan las entradas finales.`);
  if (badToc) warnings.push(`${badToc} entrada(s) del índice no apuntan a ninguna página; se omiten.`);
  const leftovers = input.filter((f) => !isJunk(f.name) && f !== manifestFile && !guidedDocs.has(f.name) && !byPath.has(f.name));
  if (leftovers.length) warnings.push(`${leftovers.length} fichero(s) que no son páginas (audio, imágenes alternativas...) no se incluyen en el CBZ.`);

  return { manifest, files, warnings, extra };
}
