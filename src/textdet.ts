// Detección de texto con un modelo (PP-OCRv5 det, DB de PaddleOCR): dónde hay líneas de texto en la
// página, con cualquier fondo y color (bocadillos, cartelas oscuras, texto suelto sobre el dibujo,
// onomatopeyas). Universal: recibe los píxeles y una función que ejecuta el modelo; quien llama decide
// dónde (ONNX Runtime en Node, en el navegador, en la CPU o en la GPU).
//
// Después, las líneas se agrupan en regiones y se combinan con los bocadillos del detector clásico
// (bubbles.ts): un bocadillo sin ninguna línea de texto dentro se descarta (caras, ropa) y las líneas
// que no caen en ningún bocadillo forman regiones nuevas (cartelas, texto suelto, onomatopeyas).
import { insideShape } from './ocr/region.ts';
import type { DetectedBubble } from './bubbles.ts';
import type { Pixels } from './pixels.ts';

/** Ejecuta el modelo: tensor [1, 3, alto, ancho] → mapa de probabilidad [alto × ancho]. */
export type TextDetRunner = (input: Float32Array, width: number, height: number) => Promise<Float32Array>;

export interface TextDetOptions {
  /**
   * Lado mayor de cada trozo que ve el modelo. Por defecto 1280: medido en 25 páginas, encuentra más
   * texto pequeño y propone menos regiones falsas que 960 (el del entrenamiento); 1600 ya no mejora.
   */
  limit: number;
  /** Umbral de la probabilidad y puntuación mínima de una caja (DB). */
  thresh: number;
  boxThresh: number;
  /** Cuánto se agranda cada caja (DB: área × ratio / perímetro). */
  unclip: number;
  /** Proporción alto/ancho a partir de la cual una página se parte en trozos (tiras verticales). */
  tileRatio: number;
}

export const DEFAULT_TEXT_DET: TextDetOptions = { limit: 1280, thresh: 0.3, boxThresh: 0.6, unclip: 1.5, tileRatio: 2 };

/** Una caja en fracción de la página. `core`: la de la línea antes de agrandarla (DB), para mirar el hueco real entre dos líneas. */
export interface TextBox { x: number; y: number; w: number; h: number; score: number; core?: { x: number; y: number; w: number; h: number } }

const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];

/** Tensor del modelo para la zona `y0`–`y1` de la página, escalada a `W`×`H` (BGR normalizado). */
function tensor(px: Pixels, y0: number, y1: number, W: number, H: number): Float32Array {
  const out = new Float32Array(3 * W * H);
  const sx = px.width / W, sy = (y1 - y0) / H, d = px.data, plane = W * H;
  for (let y = 0; y < H; y++) {
    const fy = Math.min(y1 - 1, Math.max(y0, y0 + (y + 0.5) * sy - 0.5));
    const ya = Math.floor(fy), yb = Math.min(y1 - 1, ya + 1), ty = fy - ya;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(px.width - 1, Math.max(0, (x + 0.5) * sx - 0.5));
      const xa = Math.floor(fx), xb = Math.min(px.width - 1, xa + 1), tx = fx - xa;
      const a = (ya * px.width + xa) * 4, b = (ya * px.width + xb) * 4, c = (yb * px.width + xa) * 4, e = (yb * px.width + xb) * 4;
      const o = y * W + x;
      // Canal 0 = azul, 1 = verde, 2 = rojo (BGR, como PaddleOCR); la media y la desviación, en ese orden.
      for (let k = 0; k < 3; k++) {
        const ch = 2 - k;
        const v = ((d[a + ch] * (1 - tx) + d[b + ch] * tx) * (1 - ty) + (d[c + ch] * (1 - tx) + d[e + ch] * tx) * ty) / 255;
        out[k * plane + o] = (v - MEAN[k]) / STD[k];
      }
    }
  }
  return out;
}

/** Cajas de un mapa de probabilidad (posproceso DB con cajas alineadas: el rotulado va en horizontal). */
export function dbBoxes(prob: Float32Array, W: number, H: number, o: Pick<TextDetOptions, 'thresh' | 'boxThresh' | 'unclip'> = DEFAULT_TEXT_DET) {
  const seen = new Uint8Array(W * H), q = new Int32Array(W * H);
  const boxes: { x0: number; y0: number; x1: number; y1: number; score: number; core: { x0: number; y0: number; x1: number; y1: number } }[] = [];
  for (let s = 0; s < W * H; s++) {
    if (seen[s] || prob[s] <= o.thresh) continue;
    let head = 0, tail = 0, sum = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
    q[tail++] = s; seen[s] = 1;
    while (head < tail) {
      const i = q[head++], x = i % W, y = (i / W) | 0;
      sum += prob[i];
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1]) {
        if (j >= 0 && !seen[j] && prob[j] > o.thresh) { seen[j] = 1; q[tail++] = j; }
      }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (Math.min(w, h) < 3 || sum / tail < o.boxThresh) continue;
    const d = (w * h * o.unclip) / (2 * (w + h));
    if (Math.min(w, h) + 2 * d < 5) continue;
    boxes.push({ x0: Math.max(0, x0 - d), y0: Math.max(0, y0 - d), x1: Math.min(W, x1 + 1 + d), y1: Math.min(H, y1 + 1 + d), score: sum / tail, core: { x0, y0, x1: x1 + 1, y1: y1 + 1 } });
  }
  return boxes;
}

/**
 * Líneas de texto de una página. Las páginas muy altas (tiras de webtoon) se parten en trozos que se
 * solapan; cada trozo se reduce para que su lado mayor no pase de `limit`.
 */
export async function detectTextLines(px: Pixels, run: TextDetRunner, options: Partial<TextDetOptions> = {}): Promise<TextBox[]> {
  const o = { ...DEFAULT_TEXT_DET, ...options };
  const { width: PW, height: PH } = px;
  const tileH = PH / PW > o.tileRatio ? Math.round(PW * 1.5) : PH;
  const step = tileH === PH ? PH : Math.round(tileH * 0.8);
  const all: TextBox[] = [];
  for (let y0 = 0; y0 < PH; y0 += step) {
    const y1 = Math.min(PH, y0 + tileH);
    const s = Math.min(1, o.limit / Math.max(PW, y1 - y0));
    const W = Math.max(32, Math.round((PW * s) / 32) * 32), H = Math.max(32, Math.round(((y1 - y0) * s) / 32) * 32);
    const prob = await run(tensor(px, y0, y1, W, H), W, H);
    const kx = PW / W, ky = (y1 - y0) / H;
    for (const b of dbBoxes(prob, W, H, o)) {
      // Lo que toca el corte entre trozos (salvo al final de la página) sale entero en el siguiente.
      if (y1 < PH && b.y1 >= H - 2) continue;
      const c = b.core;
      all.push({
        x: (b.x0 * kx) / PW, y: (y0 + b.y0 * ky) / PH, w: ((b.x1 - b.x0) * kx) / PW, h: ((b.y1 - b.y0) * ky) / PH, score: b.score,
        core: { x: (c.x0 * kx) / PW, y: (y0 + c.y0 * ky) / PH, w: ((c.x1 - c.x0) * kx) / PW, h: ((c.y1 - c.y0) * ky) / PH },
      });
    }
    if (y1 >= PH) break;
  }
  // Las de la zona en que se solapan dos trozos salen dos veces: se queda la mayor.
  const area = (b: TextBox) => b.w * b.h;
  const inter = (a: TextBox, b: TextBox) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  all.sort((a, b) => area(b) - area(a));
  const out: TextBox[] = [];
  for (const b of all) if (!out.some((k) => inter(k, b) > area(b) * 0.6)) out.push(b);
  return out;
}

/**
 * ¿Separa a dos líneas vecinas un trazo oscuro (el contorno de un bocadillo, el borde de una viñeta)?
 * Se mira el hueco entre ellas: si casi todo él (al través) tiene algún píxel oscuro, son de
 * bocadillos distintos. Dentro de un mismo bocadillo, entre dos líneas solo hay papel.
 */
function separatedBy(px: Pixels, a: TextBox, b: TextBox, vertical: boolean): boolean {
  // Con las cajas agrandadas (cubren la letra entera; el núcleo de DB es más estrecho que el texto y su
  // hueco incluiría trozos de letras). Si se tocan, están demasiado juntas para ser de bocadillos distintos.
  const ca = a, cb = b;
  const [first, second] = vertical ? (ca.y <= cb.y ? [ca, cb] : [cb, ca]) : (ca.x <= cb.x ? [ca, cb] : [cb, ca]);
  const W = px.width, H = px.height, d = px.data;
  const dark = (x: number, y: number) => { const i = (y * W + x) * 4; return d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114 < 100; };
  // Hueco a lo largo (filas o columnas entre las dos) y tramo al través (lo que comparten, o lo que abarcan).
  const g0 = Math.ceil((vertical ? first.y + first.h : first.x + first.w) * (vertical ? H : W));
  const g1 = Math.floor((vertical ? second.y : second.x) * (vertical ? H : W));
  if (g1 - g0 < 1) return false;
  const lo = vertical ? Math.max(first.x, second.x) : Math.max(first.y, second.y);
  const hi = vertical ? Math.min(first.x + first.w, second.x + second.w) : Math.min(first.y + first.h, second.y + second.h);
  const [t0, t1] = hi - lo > 0 ? [lo, hi] : vertical ? [Math.min(first.x, second.x), Math.max(first.x + first.w, second.x + second.w)] : [Math.min(first.y, second.y), Math.max(first.y + first.h, second.y + second.h)];
  const s0 = Math.max(0, Math.floor(t0 * (vertical ? W : H))), s1 = Math.min((vertical ? W : H) - 1, Math.ceil(t1 * (vertical ? W : H)));
  if (s1 - s0 < 3) return false;
  let crossed = 0;
  for (let t = s0; t <= s1; t++) {
    for (let g = g0; g < g1; g++) if (vertical ? dark(t, g) : dark(g, t)) { crossed++; break; }
  }
  return crossed >= (s1 - s0 + 1) * 0.7;
}

/**
 * Agrupa las líneas en regiones (un bocadillo, una cartela): líneas de alto parecido, una debajo de
 * otra con poco hueco y que se solapan en horizontal, o una al lado de otra en la misma fila. Con los
 * píxeles de la página (`px`), no se juntan dos líneas separadas por un trazo oscuro: dos bocadillos
 * pegados, o dos viñetas.
 */
export function groupTextLines(lines: TextBox[], pageW: number, pageH: number, px?: Pixels): (TextBox & { lines: number })[] {
  const L = lines.map((b) => ({ x0: b.x * pageW, y0: b.y * pageH, x1: (b.x + b.w) * pageW, y1: (b.y + b.h) * pageH, score: b.score, box: b }));
  const parent = L.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
    const a = L[i], b = L[j], ha = a.y1 - a.y0, hb = b.y1 - b.y0;
    if (Math.max(ha, hb) > Math.min(ha, hb) * 1.8) continue;
    const gapY = Math.max(a.y0, b.y0) - Math.min(a.y1, b.y1);
    const overlapX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    const gapX = -overlapX;
    // Una debajo de otra (bocadillo de varias líneas) o una al lado de otra en la misma fila.
    const stacked = gapY <= Math.min(ha, hb) * 0.6 && overlapX > -Math.min(ha, hb) * 0.5;
    const sameRow = gapY < -Math.min(ha, hb) * 0.5 && gapX <= Math.min(ha, hb) * 1.2;
    if (!stacked && !sameRow) continue;
    if (px && separatedBy(px, a.box, b.box, stacked)) continue;
    parent[find(i)] = find(j);
  }
  const groups = new Map<number, typeof L>();
  L.forEach((b, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), b]); });
  return [...groups.values()].map((g) => {
    const x0 = Math.min(...g.map((b) => b.x0)), y0 = Math.min(...g.map((b) => b.y0)), x1 = Math.max(...g.map((b) => b.x1)), y1 = Math.max(...g.map((b) => b.y1));
    return { x: x0 / pageW, y: y0 / pageH, w: (x1 - x0) / pageW, h: (y1 - y0) / pageH, score: Math.max(...g.map((b) => b.score)), lines: g.length };
  });
}

/**
 * Las líneas de un bocadillo en grupos que separa un trazo oscuro, y solo eso: dentro de un mismo
 * bocadillo puede haber mucho hueco entre líneas, y eso no lo parte.
 */
function groupBySeparators(lines: TextBox[], px: Pixels): TextBox[] {
  const parent = lines.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const a = lines[i], b = lines[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    // Una encima de otra, se mira el hueco en vertical; una al lado de otra, en horizontal; en diagonal, se juntan.
    const sep = ox > 0 ? separatedBy(px, a, b, true) : oy > 0 ? separatedBy(px, a, b, false) : false;
    if (!sep) parent[find(i)] = find(j);
  }
  const groups = new Map<number, TextBox[]>();
  lines.forEach((l, i) => { const r = find(i); groups.set(r, [...(groups.get(r) ?? []), l]); });
  return [...groups.values()].map((g) => {
    const x0 = Math.min(...g.map((b) => b.x)), y0 = Math.min(...g.map((b) => b.y)), x1 = Math.max(...g.map((b) => b.x + b.w)), y1 = Math.max(...g.map((b) => b.y + b.h));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, score: Math.max(...g.map((b) => b.score)) };
  });
}

type Pt = [number, number];
/** La forma como polígono (la elipse, con 36 vértices). */
function polygonOf(s: DetectedBubble['shape']): Pt[] {
  if (s.type === 'polygon') return s.points.map((p) => [p[0], p[1]]);
  if (s.type === 'rect') return [[s.x, s.y], [s.x + s.w, s.y], [s.x + s.w, s.y + s.h], [s.x, s.y + s.h]];
  return Array.from({ length: 36 }, (_, i) => [s.cx + s.rx * Math.cos((i / 36) * 2 * Math.PI), s.cy + s.ry * Math.sin((i / 36) * 2 * Math.PI)] as Pt);
}
/** Lo del polígono a un lado de la recta `eje = c` (Sutherland–Hodgman con un semiplano). */
function clip(poly: Pt[], axis: 0 | 1, c: number, keepLow: boolean): Pt[] {
  const inside = (p: Pt) => (keepLow ? p[axis] <= c : p[axis] >= c);
  const out: Pt[] = [];
  poly.forEach((p, i) => {
    const q = poly[(i + 1) % poly.length];
    if (inside(p)) out.push(p);
    if (inside(p) !== inside(q)) {
      const t = (c - p[axis]) / (q[axis] - p[axis]);
      out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]);
    }
  });
  return out;
}
/**
 * Parte un bocadillo que contiene varios grupos de líneas (dos bocadillos pegados que el detector
 * clásico vio como uno) por el hueco entre ellos, en vertical u horizontal; si no hay un hueco limpio,
 * lo deja entero.
 */
function splitBubble(shape: DetectedBubble['shape'], groups: TextBox[], axes: (0 | 1)[] = [0, 1]): DetectedBubble['shape'][] {
  if (groups.length < 2) return [shape];
  for (const axis of axes) {
    const lo = (g: TextBox) => (axis === 0 ? g.x : g.y), hi = (g: TextBox) => (axis === 0 ? g.x + g.w : g.y + g.h);
    const sorted = [...groups].sort((a, b) => lo(a) - lo(b));
    let best = -1, bestGap = 0, reach = hi(sorted[0]);
    for (let k = 1; k < sorted.length; k++) {
      const gap = lo(sorted[k]) - reach;
      if (gap > bestGap) { bestGap = gap; best = k; }
      reach = Math.max(reach, hi(sorted[k]));
    }
    if (best < 0) continue;
    const c = lo(sorted[best]) - bestGap / 2;
    const poly = polygonOf(shape);
    const a = clip(poly, axis, c, true), b = clip(poly, axis, c, false);
    if (a.length < 3 || b.length < 3) continue;
    const piece = (p: Pt[]): DetectedBubble['shape'] => ({ type: 'polygon', points: p.map(([x, y]) => [round(x), round(y)] as [number, number]) });
    return [...splitBubble(piece(a), sorted.slice(0, best), axes), ...splitBubble(piece(b), sorted.slice(best), axes)];
  }
  return [shape];
}

export interface CombineOptions {
  /** Tamaño de la página en píxeles (para los filtros). */
  width: number; height: number;
  /** Regiones nuevas descartadas: más estrechas que esto (px) o con menos puntuación (trocitos de trama o pelo). */
  minWidth?: number; minScore?: number;
  /** Los píxeles de la página (a cualquier tamaño): para partir los bocadillos pegados por el trazo que los separa. */
  px?: Pixels;
}

/**
 * Bocadillos del detector clásico y regiones del modelo, juntos: un bocadillo sin ninguna línea de
 * texto dentro se descarta; una región del modelo que no cae en ningún bocadillo se añade, como
 * rectángulo (`caption`), salvo las muy estrechas o con poca puntuación (casi siempre trocitos de trama,
 * pelo o dibujo: medido en 25 páginas, quitan dos de cada tres falsas).
 */
export function combineTextDetections(bubbles: DetectedBubble[], lines: TextBox[], regions: TextBox[], o?: CombineOptions): (DetectedBubble & { score?: number })[] {
  const center = (b: TextBox) => [b.x + b.w / 2, b.y + b.h / 2] as const;
  const withText = bubbles.filter((bb) => lines.some((l) => insideShape(bb.shape, ...center(l))));
  // Un bocadillo con varios grupos de líneas separados por un trazo: dos bocadillos pegados; se parte.
  const kept: DetectedBubble[] = o?.px ? withText.flatMap((bb) => {
    // Sin las motas (mucho más bajas que las líneas de verdad): una en el hueco entre dos bloques lo taparía.
    const all = lines.filter((l) => insideShape(bb.shape, ...center(l)));
    const medH = [...all].sort((a, b) => a.h - b.h)[all.length >> 1]?.h ?? 0;
    const inside = all.filter((l) => l.h >= medH * 0.6);
    if (inside.length < 2) return [bb];
    let groups = groupBySeparators(inside, o.px!);
    let axes: (0 | 1)[] = [0, 1];
    // Sin trazo entre ellos: dos bloques de texto uno al lado del otro, a la misma altura y con un hueco
    // vacío ancho (dos bocadillos que se tocan por un lado). En vertical no: dentro de un bocadillo
    // puede haber mucho hueco entre líneas.
    if (groups.length < 2) {
      const blocks = groupTextLines(inside, o.width, o.height).sort((a, b) => a.x - b.x);
      const lineH = [...inside].sort((a, b) => a.h - b.h)[inside.length >> 1].h;
      const apart = blocks.length >= 2 && blocks.every((b, k) => k === 0 || (b.x - (blocks[k - 1].x + blocks[k - 1].w) >= lineH * 1.2
        && Math.min(b.y + b.h, blocks[k - 1].y + blocks[k - 1].h) - Math.max(b.y, blocks[k - 1].y) > Math.min(b.h, blocks[k - 1].h) * 0.3));
      if (apart) { groups = blocks; axes = [0]; }
    }
    const parts = splitBubble(bb.shape, groups, axes);
    return parts.length > 1 ? parts.map((shape) => ({ kind: bb.kind, shape })) : [bb];
  }) : withText;
  const out: (DetectedBubble & { score?: number })[] = [...kept];
  for (const r of regions) {
    // Si alguna de sus líneas cae en un bocadillo que se queda, ya está cubierta.
    if (kept.some((bb) => insideShape(bb.shape, ...center(r)))) continue;
    if (o && (r.w * o.width < (o.minWidth ?? 30) || r.score < (o.minScore ?? 0.75))) continue;
    out.push({ kind: 'caption', shape: { type: 'rect', x: round(r.x), y: round(r.y), w: round(r.w), h: round(r.h) }, score: r.score });
  }
  return out;
}

const round = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * Regiones de texto de una página con el modelo: líneas, regiones, combinación con los bocadillos del
 * detector clásico (`bubbles`) y, si se da `verify` (normalmente, leer con el OCR y ver si sale algo),
 * comprobación de las regiones nuevas dudosas: puntuación por debajo de 0,95 o menos de 60 px de ancho.
 * Las demás se dan por buenas sin leerlas. Medido en 25 páginas: del 78 % al 93 % de los textos
 * encontrados, con 10 regiones falsas frente a 19, por unos 36 ms por página de verificación.
 */
export async function detectTextRegions(px: Pixels, run: TextDetRunner, o: { bubbles: DetectedBubble[]; verify?: (shape: DetectedBubble['shape']) => Promise<boolean>; det?: Partial<TextDetOptions> }): Promise<DetectedBubble[]> {
  const lines = await detectTextLines(px, run, o.det);
  const regions = groupTextLines(lines, px.width, px.height, px);
  const out: DetectedBubble[] = [];
  for (const r of combineTextDetections(o.bubbles, lines, regions, { width: px.width, height: px.height, px })) {
    const { score, ...region } = r;
    const doubtful = score !== undefined && (score < 0.95 || (region.shape.type === 'rect' ? region.shape.w : 1) * px.width < 60);
    if (doubtful && o.verify && !(await o.verify(region.shape))) continue;
    out.push(region);
  }
  return out;
}

/**
 * Milisegundos que tarda el modelo en una página típica (1280 × 960), con una vuelta de calentamiento
 * que no cuenta: para elegir en «automático» lo más rápido de cada equipo (la GPU no siempre gana).
 */
export async function benchmarkTextDet(run: TextDetRunner, rounds = 2): Promise<number> {
  const W = 960, H = 1280, input = new Float32Array(3 * W * H).map((_, i) => ((i * 2654435761) >>> 24) / 255 - 0.5);
  await run(input, W, H);
  const times: number[] = [];
  for (let i = 0; i < rounds; i++) { const t0 = performance.now(); await run(input, W, H); times.push(performance.now() - t0); }
  return Math.min(...times);
}
