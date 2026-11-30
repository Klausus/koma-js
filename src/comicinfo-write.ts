// Generación de ComicInfo.xml coherente con koma.json, para que los lectores de CBZ que no conocen
// Koma (Mihon, Komga, Kavita, KOReader...) muestren serie, título, número, portada y capítulos.
// Solo se escribe lo que Koma sabe (incluido el catálogo de D26: autoría, sinopsis, géneros, etiquetas). Si el cómic ya traía
// un ComicInfo.xml, se conserva tal cual (incluidos campos propios como los ty: o mh: de Mihon) y solo
// se actualizan esos campos, editando el texto: nada más cambia.
import { GENRES, labelOf } from './catalog.ts';
import type { Manifest, TranslationFile } from './types.ts';

/** Orden de los elementos en el esquema de ComicInfo (v2.0 y v2.1): es una xs:sequence. */
const ORDER = [
  'Title', 'Series', 'Number', 'Count', 'Volume', 'AlternateSeries', 'AlternateNumber', 'AlternateCount', 'Summary', 'Notes',
  'Year', 'Month', 'Day', 'Writer', 'Penciller', 'Inker', 'Colorist', 'Letterer', 'CoverArtist', 'Editor', 'Translator',
  'Publisher', 'Imprint', 'Genre', 'Tags', 'Web', 'PageCount', 'LanguageISO', 'Format', 'BlackAndWhite', 'Manga',
  'Characters', 'Teams', 'Locations', 'ScanInformation', 'StoryArc', 'StoryArcNumber', 'SeriesGroup', 'AgeRating', 'Pages',
  'CommunityRating', 'MainCharacterOrTeam', 'Review', 'GTIN',
];

const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Campos que se derivan del manifiesto (y de las traducciones, para el traductor). */
export function comicInfoFields(m: Manifest, translations: TranslationFile[] = []): { fields: Record<string, string | undefined>; pages: string } {
  const imageRef = m.translations?.find((t) => t.lettering === 'image');
  const lang = imageRef?.lang;
  const pick = (t?: Record<string, string>) => (t ? (lang && t[lang]) || Object.values(t)[0] : undefined);
  const unit = m.metadata?.unit;
  const isNumbered = unit && ['chapter', 'issue', 'episode'].includes(unit.type);
  const imageFile = imageRef ? translations.find((t) => t.id === imageRef.id) : undefined;
  const translator = imageFile?.source?.type === 'human' ? imageFile.source.by : undefined;
  const isbn = m.id?.replace(/^urn:isbn:/i, '').replace(/-/g, '');
  const rtl = m.metadata?.readingDirection === 'rtl';

  // <Pages>: portada, dobles páginas, inicio de cada entrada del índice y tamaño de cada página.
  const start = new Map<string, string[]>();
  const cover = new Set<string>();
  for (const c of m.contents ?? []) {
    if (c.type === 'cover') cover.add(c.start);
    const title = pick(c.title) ?? (c.number ? `${c.type} ${c.number}` : undefined);
    if (title && c.type !== 'cover') start.set(c.start, [...(start.get(c.start) ?? []), title]);
  }
  const pages = m.pages.map((p, k) => {
    const a = [`Image="${k}"`];
    if (cover.has(p.id)) a.push('Type="FrontCover"');
    if (p.spread) a.push('DoublePage="true"');
    if (start.has(p.id)) a.push(`Bookmark="${escape(start.get(p.id)!.join(' / '))}"`);
    a.push(`ImageWidth="${p.width}"`, `ImageHeight="${p.height}"`);
    return `    <Page ${a.join(' ')} />`;
  }).join('\n');

  // Autoría por roles (D26 → campos de ComicInfo).
  const ROLE_FIELDS: Record<string, string[]> = {
    'story-and-art': ['Writer', 'Penciller'], story: ['Writer'], 'original-work': ['Writer'], art: ['Penciller'], pencils: ['Penciller'],
    inks: ['Inker'], colors: ['Colorist'], letters: ['Letterer'], cover: ['CoverArtist'], editor: ['Editor'],
  };
  const people: Record<string, string[]> = {};
  for (const c of m.metadata?.creators ?? []) {
    const name = pick(c.name);
    if (!name) continue;
    for (const r of c.roles) for (const f of ROLE_FIELDS[r] ?? []) if (!(people[f] ??= []).includes(name)) people[f].push(name);
  }
  const list = (f: string) => (people[f]?.length ? people[f].join(', ') : undefined);
  const labelLang = lang ?? 'en';
  const genres = (m.metadata?.genres ?? []).map((g) => labelOf(GENRES, g, labelLang));
  const tags = m.metadata?.tags ? (lang && m.metadata.tags[lang]) || Object.values(m.metadata.tags)[0] : undefined;
  const mangaLike = (m.metadata?.categories ?? []).some((c) => ['manga', 'manhwa', 'manhua', '4koma'].includes(c));

  return {
    fields: {
      Title: pick(m.metadata?.title),
      Series: pick(m.metadata?.series?.title),
      Number: isNumbered ? unit.number : undefined,
      Volume: unit?.type === 'volume' ? unit.number : isNumbered ? unit.volume : undefined,
      Summary: pick(m.metadata?.synopsis) ?? pick(m.metadata?.series?.synopsis),
      Writer: list('Writer'),
      Penciller: list('Penciller'),
      Inker: list('Inker'),
      Colorist: list('Colorist'),
      Letterer: list('Letterer'),
      CoverArtist: list('CoverArtist'),
      Editor: list('Editor'),
      Translator: translator,
      Genre: genres.length ? genres.join(', ') : undefined,
      Tags: tags?.length ? tags.join(', ') : undefined,
      PageCount: String(m.pages.length),
      LanguageISO: lang,
      Manga: rtl ? 'YesAndRightToLeft' : mangaLike ? 'Yes' : undefined,
      GTIN: isbn && /^\d{9}[\dX]$|^\d{13}$/i.test(isbn) ? isbn : undefined,
    },
    pages,
  };
}

/**
 * ComicInfo.xml para un manifiesto. Con `existing` (el ComicInfo.xml original), lo conserva y solo
 * sustituye o añade los campos que Koma conoce, en el orden del esquema.
 */
export function buildComicInfo(m: Manifest, translations: TranslationFile[] = [], existing?: string): string {
  const { fields, pages } = comicInfoFields(m, translations);
  const pagesBlock = `<Pages>\n${pages}\n  </Pages>`;
  if (!existing || !/<ComicInfo\b[^>]*>/i.test(existing) || !/<\/ComicInfo>/i.test(existing)) {
    const lines = ORDER.flatMap((name) => {
      if (name === 'Pages') return [`  ${pagesBlock}`];
      const v = fields[name];
      return v ? [`  <${name}>${escape(v)}</${name}>`] : [];
    });
    return `<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n${lines.join('\n')}\n</ComicInfo>\n`;
  }

  let xml = existing;
  const has = (name: string) => new RegExp(`<${name}(\\s[^>]*)?(/>|>[\\s\\S]*?</${name}>)`).test(xml);
  const set = (name: string, element: string) => {
    const re = new RegExp(`<${name}(\\s[^>]*)?(/>|>[\\s\\S]*?</${name}>)`);
    if (re.test(xml)) { xml = xml.replace(re, element); return; }
    // Insertar antes del primer elemento posterior en el esquema que exista; si no, al final.
    for (const next of ORDER.slice(ORDER.indexOf(name) + 1)) {
      const m2 = new RegExp(`([ \\t]*)<${next}(\\s|>|/>)`).exec(xml);
      if (m2) { xml = `${xml.slice(0, m2.index)}${m2[1]}${element}\n${xml.slice(m2.index)}`; return; }
    }
    xml = xml.replace(/([ \t]*)<\/ComicInfo>/i, `  ${element}\n$1</ComicInfo>`);
  };
  for (const name of ORDER) {
    if (name === 'Pages') { set('Pages', pagesBlock); continue; }
    const v = fields[name];
    if (v) set(name, `<${name}>${escape(v)}</${name}>`);
    // Sentido de lectura: si el original decía derecha a izquierda y Koma no, ya no es cierto.
    else if (name === 'Manga' && has('Manga') && /<Manga>\s*YesAndRightToLeft\s*<\/Manga>/i.test(xml)) set('Manga', '<Manga>Yes</Manga>');
  }
  return xml;
}
