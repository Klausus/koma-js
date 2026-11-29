// Lectura mínima de ComicInfo.xml: solo los campos que Koma usa como respaldo (spec §4.2).

export interface ComicInfo {
  title?: string;
  series?: string;
  number?: string;
  volume?: string;
  /** Yes, No, YesAndRightToLeft… */
  manga?: string;
  languageISO?: string;
  /** Elementos <Page> de <Pages> (ComicInfo 2.0). */
  pages: ComicInfoPage[];
}

export interface ComicInfoPage {
  /** Índice de la página, empezando en 0. */
  image: number;
  /** FrontCover, InnerCover, Roundup, Story, Advertisement, Editorial, Letters, Preview, BackCover, Other, Deleted. */
  type?: string;
  doublePage?: boolean;
  /** Marca de inicio de capítulo o sección (texto libre). */
  bookmark?: string;
}

const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()]);

export function parseComicInfo(xml: string): ComicInfo {
  const tag = (name: string) => {
    const m = xml.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`, 'i'));
    return m ? decode(m[1]) || undefined : undefined;
  };
  return {
    title: tag('Title'),
    series: tag('Series'),
    number: tag('Number'),
    volume: tag('Volume'),
    manga: tag('Manga'),
    languageISO: tag('LanguageISO'),
    pages: [...xml.matchAll(/<Page\b([^>]*?)\/?>/gi)].flatMap((m) => {
      const attr = (name: string) => {
        const a = m[1].match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i')) ?? m[1].match(new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i'));
        return a ? decode(a[1]) : undefined;
      };
      const image = Number(attr('Image'));
      if (!Number.isInteger(image) || image < 0) return [];
      const dp = attr('DoublePage');
      return [{
        image,
        type: attr('Type') || undefined,
        doublePage: dp === undefined ? undefined : dp.toLowerCase() === 'true',
        bookmark: attr('Bookmark')?.trim() || undefined,
      }];
    }),
  };
}
