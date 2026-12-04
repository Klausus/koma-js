// Volver a cortar una tira vertical (webtoon, spec §6.5): dónde están hoy los cortes entre tramos,
// dónde se puede cortar sin partir una viñeta ni un texto, y el plan para pasar a otros cortes (qué
// trozo de qué tramo va en cada tramo nuevo, y las viñetas y textos reubicados). El plan va sin píxeles;
// `composeTramo` compone la imagen de un tramo nuevo en JavaScript puro (Node, `koma recut`, el MCP), y
// el editor lo hace con un canvas del navegador, más rápido.
//
// Todas las medidas van en unidades de la tira: píxeles del primer tramo, con los demás escalados a
// su ancho (spec §6.5.1). Con todos los tramos del mismo ancho, son píxeles de las imágenes.
import { extent, stripLayout, type StripLayout } from './geometry.ts';
import type { Pixels } from './pixels.ts';
import { resizeArea } from './transform.ts';
import type { ContentsEntry, Manifest, Page, Panel, Shape, TextRegion } from './types.ts';

/** Un corte entre dos tramos, a esa altura de la tira. `locked`: empieza un capítulo y no se mueve. */
export interface StripCut { y: number; locked?: boolean }
/** Tramo vertical de la tira, de `top` a `bottom`. */
export interface Span { top: number; bottom: number }

export interface CutOptions {
  /** Alto máximo de un tramo: los más altos se cortan por los huecos (o por donde se pueda). */
  maxHeight?: number;
  /** Alto mínimo de un tramo nuevo (no se corta más cerca de otro corte). */
  minHeight?: number;
  /** Alto que no se pasa nunca (límite de dibujo de muchos navegadores y móviles). */
  hardMax?: number;
  /** Margen alrededor de viñetas y textos que tampoco se corta. */
  margin?: number;
}

const DEFAULTS = { minHeight: 200, hardMax: 16000, margin: 0 };

/** Cortes actuales: el principio de cada tramo, salvo el primero. Fijos los que empiezan capítulo. */
export function stripCuts(m: Manifest): StripCut[] {
  const L = stripLayout(m.pages);
  const starts = new Set((m.contents ?? []).map((c) => c.start));
  return m.pages.slice(1).map((p, i) => ({ y: L.starts[i + 1], ...(starts.has(p.id) ? { locked: true } : {}) }));
}

/** Lo que ocupa en la tira cada viñeta y cada texto, por separado y ordenado. */
export function stripSpans(m: Manifest): Span[] {
  const L = stripLayout(m.pages);
  const spans: Span[] = [];
  m.pages.forEach((p, k) => {
    for (const s of [...(p.panels ?? []), ...(p.texts ?? [])].map((x) => x.shape)) {
      const e = extent(s);
      spans.push({ top: L.starts[k] + e.y0 * L.heights[k], bottom: L.starts[k] + e.y1 * L.heights[k] });
    }
  });
  return spans.sort((a, b) => a.top - b.top);
}

/**
 * ¿Parte el corte una viñeta o un texto? Solo si pasa por dentro (con 1 px de tolerancia): cortar
 * justo por el borde, o entre dos viñetas que se tocan, no parte nada.
 */
export const cutCrosses = (spans: Span[], y: number, tolerance = 1) => spans.some((s) => s.top < y - tolerance && s.bottom > y + tolerance);

/** Lo que ocupan las viñetas y los textos en la tira, unido y ordenado (con un margen, si se pide). */
export function stripBlocked(m: Manifest, margin = DEFAULTS.margin): Span[] {
  const out: Span[] = [];
  for (const raw of stripSpans(m)) {
    const s = { top: raw.top - margin, bottom: raw.bottom + margin };
    const last = out.at(-1);
    if (last && s.top <= last.bottom) last.bottom = Math.max(last.bottom, s.bottom);
    else out.push({ ...s });
  }
  return out;
}

/** Huecos entre lo ocupado (donde se puede cortar), dentro de la tira. */
export function stripGaps(m: Manifest, margin = DEFAULTS.margin): Span[] {
  const total = stripLayout(m.pages).total;
  const gaps: Span[] = [];
  let y = 0;
  for (const b of stripBlocked(m, margin)) {
    if (b.top > y) gaps.push({ top: y, bottom: Math.min(b.top, total) });
    y = Math.max(y, b.bottom);
  }
  if (y < total) gaps.push({ top: y, bottom: total });
  return gaps.filter((g) => g.bottom - g.top >= 1);
}

/** ¿Cae el corte en un hueco? (Con 1 px de tolerancia en los bordes.) */
export const inGap = (y: number, gaps: Span[]) => gaps.some((g) => y >= g.top - 1 && y <= g.bottom + 1);

/** Dónde cortar en un hueco: en medio, en un píxel entero. */
const middle = (g: Span) => Math.round((g.top + g.bottom) / 2);

/**
 * El corte llevado a un hueco: si ya está en uno, igual; si no, al centro del hueco más cercano,
 * siempre que no esté a más de `tolerance` (y entre `lo` y `hi`, si se dan).
 */
export function snapCut(y: number, gaps: Span[], tolerance = Infinity, lo = -Infinity, hi = Infinity): number {
  if (inGap(y, gaps)) return Math.round(y);
  let best: number | undefined, bestD = Infinity;
  for (const g of gaps) {
    const c = middle(g);
    if (c <= lo || c >= hi) continue;
    const d = Math.min(Math.abs(g.top - y), Math.abs(g.bottom - y));
    if (d <= tolerance && d < bestD) { best = c; bestD = d; }
  }
  return best ?? Math.round(y);
}

/**
 * Corta un tramo de la tira (`from`–`to`) en trozos de `maxHeight` como mucho, por los huecos: en
 * cada paso, el último hueco que cabe. Si una viñeta es más alta, se corta en el primer hueco después
 * de ella; si no lo hay antes de `hardMax`, por donde toque (y la viñeta desborda, §6.5.1).
 */
function splitSpan(from: number, to: number, gaps: Span[], o: Required<CutOptions>): number[] {
  const cuts: number[] = [];
  const centers = gaps.map(middle).filter((c) => c > from && c < to);
  let pos = from;
  while (to - pos > o.maxHeight) {
    const fits = centers.filter((c) => c >= pos + o.minHeight && c <= pos + o.maxHeight && to - c >= o.minHeight);
    let cut = fits.at(-1);
    if (cut === undefined) {
      const after = centers.find((c) => c > pos + o.maxHeight && to - c >= o.minHeight);
      if (after !== undefined && after - pos <= o.hardMax) cut = after;
      // Sin hueco: si lo que queda no pasa del límite absoluto, se deja como está (más alto que el máximo).
      else if (to - pos <= o.hardMax) break;
      else cut = Math.round(pos + o.maxHeight);
    }
    cuts.push(cut);
    pos = cut;
  }
  return cuts;
}

const options = (m: Manifest, o: CutOptions): Required<CutOptions> => {
  const hardMax = o.hardMax ?? DEFAULTS.hardMax;
  return { minHeight: DEFAULTS.minHeight, margin: DEFAULTS.margin, maxHeight: hardMax, ...o, hardMax, ...(o.maxHeight ? { maxHeight: Math.min(o.maxHeight, hardMax) } : {}) };
};

/**
 * Ajusta unos cortes a los huecos entre viñetas, cambiando lo menos posible: cada corte que parte
 * una viñeta o un texto pasa al hueco más cercano entre sus vecinos (si no hay ninguno, se queda y la
 * viñeta desborda). Después, los tramos más altos que `maxHeight` se cortan por sus huecos. Los cortes
 * fijos (inicio de capítulo) no se mueven.
 */
export function fitCuts(m: Manifest, cuts: StripCut[], o: CutOptions = {}): StripCut[] {
  const opt = options(m, o);
  const total = stripLayout(m.pages).total;
  const gaps = stripGaps(m, opt.margin), spans = stripSpans(m);
  const sorted = [...cuts].sort((a, b) => a.y - b.y);
  const moved: StripCut[] = [];
  sorted.forEach((c, i) => {
    if (c.locked) { moved.push({ y: Math.round(c.y), locked: true }); return; }
    const prev = moved.at(-1)?.y ?? 0;
    const next = sorted[i + 1]?.y ?? total;
    // Los cortes que no parten nada se quedan donde están.
    const y = cutCrosses(spans, c.y) ? snapCut(c.y, gaps, Infinity, prev, next) : Math.round(c.y);
    // Dos cortes en el mismo hueco son uno solo (los tramos de en medio se unen).
    if (y > prev && y < total && !moved.some((x) => x.y === y)) moved.push({ y });
  });
  const out: StripCut[] = [];
  const bounds = [0, ...moved.map((c) => c.y), total];
  for (let i = 0; i + 1 < bounds.length; i++) {
    if (i > 0) out.push(moved[i - 1]);
    for (const y of splitSpan(bounds[i], bounds[i + 1], gaps, opt)) out.push({ y });
  }
  return out;
}

/** Alto máximo de tramo por defecto: cuatro veces el ancho, hasta 8.000 px, redondeado a cientos. */
export const defaultMaxHeight = (m: Manifest) => Math.round(Math.min(8000, (m.pages[0]?.width ?? 2000) * 4) / 100) * 100;

/** Cortes nuevos desde cero: solo los inicios de capítulo, y tramos de `maxHeight` como mucho. */
export function autoCuts(m: Manifest, o: CutOptions = {}): StripCut[] {
  return fitCuts(m, stripCuts(m).filter((c) => c.locked), o);
}

/** Un trozo de un tramo original dentro de un tramo nuevo (en píxeles de cada imagen). */
export interface RecutPiece {
  /** Índice del tramo original. */
  page: number;
  /** Filas de la imagen original (`sy`, alto `sh`). */
  sy: number; sh: number;
  /** Dónde va en el tramo nuevo (`dy`, alto `dh`). */
  dy: number; dh: number;
}

export interface RecutTramo {
  top: number; bottom: number;
  /** Tramo original idéntico (mismo principio y fin): su imagen se conserva tal cual. */
  keep?: number;
  pieces: RecutPiece[];
}

export interface RecutPlan {
  /** Nada cambia: los cortes son los de ahora. */
  unchanged: boolean;
  tramos: RecutTramo[];
  /** Las páginas nuevas, con sus viñetas y textos. `image` es el nombre propuesto. */
  pages: Page[];
  contents?: ContentsEntry[];
  /** Viñetas y textos que cruzan un corte (desbordan, §6.5.1). */
  crossing: number;
  /** Textos que dejan de apuntar a su viñeta, porque ahora empiezan en otro tramo (S2). */
  unlinked: string[];
}

export interface RecutOptions {
  /** Extensión de la imagen de un tramo nuevo (por defecto, la del primer tramo original que usa). */
  ext?: (t: RecutTramo) => string;
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const extOf = (name: string) => /\.([^./]+)$/.exec(name)?.[1] ?? 'png';
const dirOf = (name: string) => (name.includes('/') ? name.slice(0, name.lastIndexOf('/') + 1) : '');

/**
 * Plan para pasar a otros cortes. Los inicios de capítulo siempre son cortes (aunque no vengan).
 * Las viñetas y los textos conservan su `id` y su orden; cada uno se ancla en el tramo nuevo donde
 * empieza, y desborda si acaba en otro. Las páginas se renumeran (ids e imágenes, en orden natural:
 * S12) si siguen el patrón habitual; si no, conservan el id las que no cambian.
 */
export function planRecut(m: Manifest, cuts: StripCut[], o: RecutOptions = {}): RecutPlan {
  const L: StripLayout = stripLayout(m.pages);
  const W = m.pages[0]?.width ?? 1;
  const chapterStarts = stripCuts(m).filter((c) => c.locked).map((c) => c.y);
  const ys = [...new Set([...cuts.map((c) => Math.round(c.y)), ...chapterStarts.map(Math.round)])]
    .filter((y) => y > 0 && y < L.total - 0.5).sort((a, b) => a - b);
  const bounds = [0, ...ys, L.total];
  const near = (a: number, b: number) => Math.abs(a - b) < 0.5;

  const tramos: RecutTramo[] = [];
  for (let j = 0; j + 1 < bounds.length; j++) {
    const top = bounds[j], bottom = bounds[j + 1];
    const keep = m.pages.findIndex((_, k) => near(L.starts[k], top) && near(L.starts[k] + L.heights[k], bottom));
    const pieces: RecutPiece[] = [];
    m.pages.forEach((p, k) => {
      const a = Math.max(top, L.starts[k]), b = Math.min(bottom, L.starts[k] + L.heights[k]);
      if (b - a < 0.5) return;
      const k2px = p.height / L.heights[k];
      pieces.push({ page: k, sy: (a - L.starts[k]) * k2px, sh: (b - a) * k2px, dy: a - top, dh: b - a });
    });
    tramos.push({ top, bottom, ...(keep >= 0 ? { keep } : {}), pieces });
  }
  const unchanged = tramos.length === m.pages.length && tramos.every((t, j) => t.keep === j);

  // Ids y nombres: renumerados si las páginas siguen un patrón <prefijo><número> en orden.
  const pat = m.pages.map((p) => /^(.*?)(\d+)$/.exec(p.id));
  // El prefijo más usado (p. ej. «p» en p1, p2…), para los ids nuevos.
  const freq = new Map<string, number>();
  for (const x of pat) if (x) freq.set(x[1], (freq.get(x[1]) ?? 0) + 1);
  const prefix = [...freq].sort((a, b) => b[1] - a[1])[0]?.[0];
  const first = Number(pat[0]?.[2] ?? 1), pad = pat.find((x) => x?.[1] === prefix)?.[2].length ?? 0;
  const others = new Set([...m.pages.flatMap((p) => [...(p.panels ?? []), ...(p.texts ?? [])].map((x) => x.id)), ...(m.contents ?? []).map((c) => c.id)]);
  const seqId = (j: number) => `${prefix}${String(first + j).padStart(pad, '0')}`;
  const sequential = !unchanged && pat.every((x, i) => x && x[1] === prefix && Number(x[2]) === first + i)
    && tramos.every((_, j) => !others.has(seqId(j)));
  const used = new Set([...others, ...m.pages.map((p) => p.id)]);
  let fresh = 1;
  const freshId = () => {
    let id: string;
    do id = `${prefix ?? 's'}${String(fresh++).padStart(pad, '0')}`; while (used.has(id));
    used.add(id);
    return id;
  };
  const digits = Math.max(3, String(tramos.length).length);
  const pages: Page[] = tramos.map((t, j) => {
    const src = m.pages[t.keep ?? t.pieces[0].page];
    const id = sequential ? seqId(j) : t.keep !== undefined ? src.id : freshId();
    const ext = t.keep !== undefined ? extOf(src.image) : (o.ext?.(t) ?? extOf(src.image));
    const image = unchanged ? src.image : `${dirOf(src.image)}${String(j + 1).padStart(digits, '0')}.${ext}`;
    const page: Page = t.keep !== undefined
      ? { id, image, width: src.width, height: src.height, ...(src.depth ? { depth: src.depth } : {}) }
      : { id, image, width: W, height: Math.round(t.bottom - t.top) };
    return page;
  });

  // Viñetas y textos, en el orden de lectura de siempre, en el tramo donde empiezan.
  const tramoAt = (y: number) => {
    let j = 0;
    while (j + 1 < tramos.length && tramos[j + 1].top <= y + 1e-6) j++;
    return j;
  };
  let crossing = 0;
  const unlinked: string[] = [];
  const panelPage = new Map<string, number>();
  const place = <T extends Panel | TextRegion>(item: T, k: number): [number, T] => {
    const e = extent(item.shape);
    const j = tramoAt(L.starts[k] + Math.max(0, e.y0) * L.heights[k]);
    const t = tramos[j], h = t.bottom - t.top;
    // De coordenadas del tramo original a las del nuevo (alto en unidades de la tira → del tramo nuevo).
    const y = (v: number) => r4((L.starts[k] + v * L.heights[k] - t.top) / h);
    const dy = (v: number) => r4((v * L.heights[k]) / h);
    const s = item.shape;
    const shape: Shape = s.type === 'rect' ? { ...s, y: y(s.y), h: dy(s.h) }
      : s.type === 'ellipse' ? { ...s, cy: y(s.cy), ry: dy(s.ry) }
      : { ...s, points: s.points.map(([px, py]) => [px, y(py)] as [number, number]) };
    if (extent(shape).y1 > 1.0001) crossing++;
    return [j, { ...structuredClone(item), shape }];
  };
  m.pages.forEach((p, k) => {
    for (const v of p.panels ?? []) {
      const [j, nv] = place(v, k);
      (pages[j].panels ??= []).push(nv);
      panelPage.set(v.id, j);
    }
  });
  m.pages.forEach((p, k) => {
    for (const t of p.texts ?? []) {
      const [j, nt] = place(t, k);
      if (nt.panel !== undefined && panelPage.get(nt.panel) !== j) { unlinked.push(nt.id); delete nt.panel; }
      (pages[j].texts ??= []).push(nt);
    }
  });

  // Índice: cada entrada empieza en el tramo de su primera fila y acaba en el de su última.
  const contents = m.contents?.map((c) => {
    const s = m.pages.findIndex((p) => p.id === c.start), e = m.pages.findIndex((p) => p.id === c.end);
    if (s < 0 || e < 0) return structuredClone(c);
    return { ...structuredClone(c), start: pages[tramoAt(L.starts[s])].id, end: pages[tramoAt(L.starts[e] + L.heights[e] - 0.5)].id };
  });

  return { unchanged, tramos, pages, ...(contents ? { contents } : {}), crossing, unlinked };
}

/** Amplía (o reduce un poco) con interpolación bilineal; para reducir de verdad, `resizeArea`. */
function resizeBilinear(px: Pixels, w: number, h: number): Pixels {
  const { width: W, height: H, data } = px;
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(H - 1, Math.max(0, ((y + 0.5) * H) / h - 0.5)), y0 = Math.floor(fy), y1 = Math.min(H - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(W - 1, Math.max(0, ((x + 0.5) * W) / w - 0.5)), x0 = Math.floor(fx), x1 = Math.min(W - 1, x0 + 1), tx = fx - x0;
      const a = (y0 * W + x0) * 4, b = (y0 * W + x1) * 4, c = (y1 * W + x0) * 4, d = (y1 * W + x1) * 4, o = (y * w + x) * 4;
      for (let k = 0; k < 4; k++) {
        out[o + k] = Math.round((data[a + k] * (1 - tx) + data[b + k] * tx) * (1 - ty) + (data[c + k] * (1 - tx) + data[d + k] * tx) * ty);
      }
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * Imagen de un tramo nuevo del plan (uno sin `keep`): sus trozos de los tramos originales, uno debajo
 * de otro y escalados al ancho de la tira si algún original tenía otro ancho. `source` da los píxeles
 * de cada tramo original (por índice). Fondo blanco opaco donde no llegue nada.
 */
export async function composeTramo(plan: RecutPlan, j: number, source: (k: number) => Pixels | Promise<Pixels>): Promise<Pixels> {
  const { width: W, height: H } = plan.pages[j];
  const data = new Uint8Array(W * H * 4).fill(255);
  for (const p of plan.tramos[j].pieces) {
    const src = await source(p.page);
    const d0 = Math.max(0, Math.round(p.dy)), d1 = Math.min(H, Math.round(p.dy + p.dh)), rows = d1 - d0;
    if (rows <= 0) continue;
    if (src.width === W && Math.abs(p.sh - rows) < 1) {
      // Mismo ancho y sin escalar: se copian las filas tal cual.
      const s0 = Math.min(Math.max(0, Math.round(p.sy)), src.height - rows);
      data.set(src.data.subarray(s0 * W * 4, (s0 + rows) * W * 4), d0 * W * 4);
      continue;
    }
    const s0 = Math.max(0, Math.floor(p.sy)), s1 = Math.min(src.height, Math.ceil(p.sy + p.sh));
    const crop: Pixels = { width: src.width, height: s1 - s0, data: src.data.subarray(s0 * src.width * 4, s1 * src.width * 4) };
    const scaled = crop.width >= W && crop.height >= rows ? resizeArea(crop, W, rows) : resizeBilinear(crop, W, rows);
    data.set(scaled.data, d0 * W * 4);
  }
  return { width: W, height: H, data };
}
