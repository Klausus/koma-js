// Tipos del formato Koma 0.1 (ver la especificación y los esquemas en vendor/koma).

export type Shape =
  | { type: 'rect'; x: number; y: number; w: number; h: number }
  | { type: 'ellipse'; cx: number; cy: number; rx: number; ry: number }
  | { type: 'polygon'; points: [number, number][] };

/** Mapa idioma → texto. */
export type LocalizedText = Record<string, string>;

export type ReadingDirection = 'ltr' | 'rtl';
export type Layout = 'paged' | 'scrolled';

export interface Series { id?: string; title?: LocalizedText }

export interface Unit {
  /** volume, chapter, issue, episode, season, oneshot, special o un valor propio x-… */
  type: string;
  number?: string;
  volume?: string;
  season?: string;
}

export interface Metadata {
  title?: LocalizedText;
  series?: Series;
  unit?: Unit;
  readingDirection?: ReadingDirection;
  layout?: Layout;
}

export interface ContentsEntry {
  id: string;
  type: string;
  number?: string;
  title?: LocalizedText;
  start: string;
  end: string;
}

export interface TranslationRef {
  id: string;
  /** Etiqueta BCP 47 ya en forma canónica (alias aplicados). */
  lang: string;
  lettering: 'image' | 'text';
  label?: string;
  href?: string;
}

export interface Panel { id: string; shape: Shape }

export interface TextStyle {
  /** Color #RRGGBB, o "none": sin relleno, el texto se pinta sobre la imagen. */
  background?: string;
  color?: string;
}

export interface TextRegion {
  id: string;
  kind: string;
  shape: Shape;
  panel?: string;
  rotation?: number;
  style?: TextStyle;
}

export interface Page {
  id: string;
  image: string;
  width: number;
  height: number;
  side?: 'left' | 'right' | 'center';
  spread?: boolean;
  panels?: Panel[];
  texts?: TextRegion[];
}

export interface Manifest {
  koma: string;
  id?: string;
  extensions?: string[];
  metadata?: Metadata;
  contents?: ContentsEntry[];
  translations?: TranslationRef[];
  pages: Page[];
}

export interface TranslationSource {
  type: 'original' | 'human' | 'machine';
  from?: string;
  by?: string;
  publisher?: string;
  edition?: string;
  date?: string;
  tool?: string;
}

export interface TranslationFile {
  koma: string;
  id: string;
  /** Etiqueta BCP 47 ya en forma canónica (alias aplicados). */
  lang: string;
  label?: string;
  writingMode?: 'horizontal-tb' | 'vertical-rl';
  source?: TranslationSource;
  title?: string;
  seriesTitle?: string;
  contents?: Record<string, string>;
  texts: Record<string, string>;
}
