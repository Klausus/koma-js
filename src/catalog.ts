// Datos de catálogo (spec §4.2, D26): vocabularios de géneros, categorías y roles, y utilidades que
// comparten los importadores (ComicInfo, EPUB, ACBF, Divina, PDF) y el escritor de ComicInfo.xml.
import vocabulary from './data/vocabulary-0.1.json' with { type: 'json' };
import { canonicalLang } from './lang.ts';
import type { Creator, LocalizedList, Metadata } from './types.ts';

type Labels = Record<string, Record<string, string>>;
export const GENRES = vocabulary.genres as Labels;
export const CATEGORIES = vocabulary.categories as Labels;
export const ROLES = vocabulary.roles as Labels;

/** Etiqueta para mostrar un valor de vocabulario en un idioma (por defecto, inglés). */
export function labelOf(vocab: Labels, id: string, lang = 'en'): string {
  const l = vocab[id];
  if (!l) return id.replace(/^x-/, '');
  return l[lang] ?? l[lang.split('-')[0]] ?? l.en;
}

const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[\s_]+/g, '-').trim();

/** Índice de sinónimos → id para reconocer un género o categoría escrito a mano en cualquier idioma conocido. */
function index(vocab: Labels, extra: Record<string, string> = {}) {
  const m = new Map<string, string>();
  for (const [id, labels] of Object.entries(vocab)) {
    m.set(norm(id), id);
    for (const l of Object.values(labels)) m.set(norm(l), id);
  }
  for (const [k, id] of Object.entries(extra)) m.set(norm(k), id);
  return m;
}
const GENRE_INDEX = index(GENRES, {
  'sci-fi': 'science-fiction', scifi: 'science-fiction', 'ciencia-ficcion': 'science-fiction', humor: 'comedy', humour: 'comedy',
  'police': 'crime', 'detective': 'mystery', military: 'war', militar: 'war', history: 'historical', historia: 'historical',
  'slice of life': 'slice-of-life', 'recuentos de la vida': 'slice-of-life', 'school': 'school-life', escolar: 'school-life',
  'super-heroes': 'superhero', superheroes: 'superhero', 'artes-marciales': 'martial-arts', terror: 'horror', suspense: 'thriller',
  deporte: 'sports', sport: 'sports', cocina: 'gourmet', cooking: 'gourmet', food: 'gourmet', aventuras: 'adventure', comedia: 'comedy',
  'non-fiction': 'non-fiction', nonfiction: 'non-fiction', 'no-ficcion': 'non-fiction', biografia: 'biography',
});
const CATEGORY_INDEX = index(CATEGORIES, {
  'american-comic': 'american', 'us-comic': 'american', 'bd': 'european', 'bande-dessinee': 'european', fumetti: 'european',
  'yonkoma': '4koma', 'web-comic': 'webcomic', 'novela grafica': 'graphic-novel', 'graphic novel': 'graphic-novel',
});

export const genreId = (label: string): string | undefined => GENRE_INDEX.get(norm(label));
export const categoryId = (label: string): string | undefined => CATEGORY_INDEX.get(norm(label));

/** Separa una lista escrita como texto: "Acción, Aventura; Comedia". */
export const splitList = (s: string | undefined): string[] =>
  (s ?? '').split(/[,;]/).map((x) => x.trim()).filter(Boolean);

/**
 * Reparte etiquetas de texto (géneros de ComicInfo, dc:subject de EPUB...) entre el vocabulario común
 * (géneros y categorías) y las etiquetas libres, que quedan en el idioma indicado.
 */
export function classify(labels: string[], lang: string): Pick<Metadata, 'genres' | 'categories' | 'tags'> {
  const genres = new Set<string>(), categories = new Set<string>(), free: string[] = [];
  for (const l of labels) {
    const g = genreId(l), c = categoryId(l);
    if (g) genres.add(g);
    else if (c) categories.add(c);
    else if (!free.includes(l)) free.push(l);
  }
  return {
    ...(genres.size ? { genres: [...genres] } : {}),
    ...(categories.size ? { categories: [...categories] } : {}),
    ...(free.length ? { tags: { [canonicalLang(lang)]: free } } : {}),
  };
}

/** Añade una persona con un rol (si ya está, suma el rol). */
export function addCreator(list: Creator[], name: string, role: string, lang = 'und'): void {
  const n = name.replace(/\s+/g, ' ').trim();
  if (!n) return;
  const key = canonicalLang(lang);
  const existing = list.find((c) => Object.values(c.name).some((v) => v.toLowerCase() === n.toLowerCase()));
  if (existing) { if (!existing.roles.includes(role)) existing.roles.push(role); return; }
  list.push({ name: { [key]: n }, roles: [role] });
}

/** Si una persona tiene guion y dibujo, es autoría íntegra. */
export function mergeStoryAndArt(list: Creator[]): Creator[] {
  for (const c of list) {
    if (c.roles.includes('story') && c.roles.includes('art')) c.roles = ['story-and-art', ...c.roles.filter((r) => r !== 'story' && r !== 'art')];
  }
  return list;
}

/** Junta dos mapas de etiquetas libres por idioma. */
export function mergeTags(a: LocalizedList | undefined, b: LocalizedList | undefined): LocalizedList | undefined {
  if (!a) return b;
  if (!b) return a;
  const out: LocalizedList = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = [...new Set([...(out[k] ?? []), ...v])];
  return out;
}

/** Texto plano de un HTML sencillo (descripciones de EPUB y Divina). */
export const htmlText = (s: string) =>
  s.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
      e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
        : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()])
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim();

/** Rol provisional para "autor" sin más detalle (dc:creator aut, author de Divina, /Author de PDF). */
export const AUTHOR = 'x-koma-author';

/**
 * Resuelve el rol "autor" genérico: si nadie más tiene un rol de dibujo, es autoría íntegra
 * (`story-and-art`); si alguien dibuja, es guion (`story`).
 */
export function resolveAuthors(list: Creator[]): Creator[] {
  const someoneDraws = list.some((c) => c.roles.some((r) => ['art', 'pencils', 'inks', 'story-and-art'].includes(r)));
  for (const c of list) {
    if (!c.roles.includes(AUTHOR)) continue;
    const role = someoneDraws ? 'story' : 'story-and-art';
    c.roles = [...new Set(c.roles.map((r) => (r === AUTHOR ? role : r)))];
  }
  return mergeStoryAndArt(list);
}
