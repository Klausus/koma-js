// Detección de viñetas en una página de cómic o manga (no tiras verticales: para eso, webtoon.ts) y
// orden de lectura. Universal y sin dependencias: recibe los píxeles ya decodificados.
//
// Método: la página se reduce (~480 px de ancho), se estima el color del fondo con la mediana del
// borde (así funcionan también los fondos negros), se marca como "tinta" lo que se distingue de él y
// se buscan las zonas de tinta conectadas: cada viñeta, con su marco y su dibujo, es una de ellas y
// los huecos entre viñetas las separan. Lo pequeño (números de página, textos sueltos) y lo que está
// dentro de otra viñeta se descarta. Las viñetas inclinadas salen como polígono.
//
// Límites conocidos: dos viñetas que se tocan (sin hueco) o un bocadillo que cruza el hueco se funden
// en una; una página sin marcos ni huecos queda como una sola viñeta. Por eso el editor permite
// corregir: la detección propone.
import type { Pixels } from './pixels.ts';
import type { ReadingDirection, Shape } from './types.ts';
import { resizeArea } from './transform.ts';

export interface PanelDetectionOptions {
  /** Ancho al que se reduce la página para analizarla (suficiente para conservar huecos finos). */
  width: number;
  /** Diferencia mínima con el fondo (0–255) para contar como tinta. */
  inkDelta: number;
  /** Tamaño mínimo de una viñeta, en fracción del ancho y del alto de la página. */
  minSide: number;
  /** Área mínima de una viñeta, en fracción del área de la página. */
  minArea: number;
  /** Proporción de su rectángulo que debe llenar una viñeta para considerarla rectangular. */
  rectFill: number;
}

export const DEFAULT_PANEL_DETECTION: PanelDetectionOptions = { width: 800, inkDelta: 40, minSide: 0.06, minArea: 0.012, rectFill: 0.965 };

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Color de fondo: mediana de cada canal en el borde de la página. */
function background(px: Pixels): [number, number, number] {
  const { width: w, height: h, data } = px;
  const band = Math.max(1, Math.round(Math.min(w, h) * 0.015));
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  let n = 0;
  const add = (x: number, y: number) => { const i = (y * w + x) * 4; hist[0][data[i]]++; hist[1][data[i + 1]]++; hist[2][data[i + 2]]++; n++; };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < band || y < band || x >= w - band || y >= h - band) add(x, y);
  const median = (hh: Uint32Array) => { let acc = 0; for (let v = 0; v < 256; v++) { acc += hh[v]; if (acc >= n / 2) return v; } return 255; };
  return [median(hist[0]), median(hist[1]), median(hist[2])];
}

interface Component { id: number; x0: number; y0: number; x1: number; y1: number; count: number }

/** Envolvente convexa (cadena monótona). */
export function hull(points: [number, number][]): [number, number][] {
  const p = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: number[], a: number[], b: number[]) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: [number, number][] = [], upper: [number, number][] = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (const q of [...p].reverse()) { while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return [...lower.slice(0, -1), ...upper.slice(0, -1)];
}

export const polyArea = (pts: [number, number][]) => Math.abs(pts.reduce((a, p, i) => { const q = pts[(i + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

/** Simplifica un polígono cerrado (Ramer–Douglas–Peucker) a como mucho `max` vértices. */
export function simplify(pts: [number, number][], eps: number, max = 8): [number, number][] {
  const rdp = (a: [number, number][], e: number): [number, number][] => {
    if (a.length < 3) return a;
    const [s, t] = [a[0], a[a.length - 1]];
    const len = Math.hypot(t[0] - s[0], t[1] - s[1]) || 1;
    let best = -1, dmax = 0;
    for (let i = 1; i < a.length - 1; i++) {
      const d = Math.abs((t[1] - s[1]) * a[i][0] - (t[0] - s[0]) * a[i][1] + t[0] * s[1] - t[1] * s[0]) / len;
      if (d > dmax) { dmax = d; best = i; }
    }
    if (dmax <= e) return [s, t];
    return [...rdp(a.slice(0, best + 1), e).slice(0, -1), ...rdp(a.slice(best), e)];
  };
  // Se parte por el vértice más lejano al primero para no perder esquinas.
  let far = 0, fd = 0;
  pts.forEach((p, i) => { const d = Math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]); if (d > fd) { fd = d; far = i; } });
  let e = eps, out: [number, number][] = [];
  for (let k = 0; k < 8; k++, e *= 1.5) {
    const a = rdp(pts.slice(0, far + 1), e), b = rdp([...pts.slice(far), pts[0]], e);
    out = [...a.slice(0, -1), ...b.slice(0, -1)];
    if (out.length <= max) break;
  }
  return out;
}

/** Viñetas de una página, ya en orden de lectura. */
export function detectPanels(page: Pixels, readingDirection: ReadingDirection = 'ltr', options: Partial<PanelDetectionOptions> = {}): Shape[] {
  const o = { ...DEFAULT_PANEL_DETECTION, ...options };
  const px = page.width > o.width ? resizeArea(page, o.width, Math.max(1, Math.round((page.height * o.width) / page.width))) : page;
  const { width: w, height: h, data } = px;
  const [br, bg, bb] = background(px);
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const d = Math.max(Math.abs(data[i * 4] - br), Math.abs(data[i * 4 + 1] - bg), Math.abs(data[i * 4 + 2] - bb));
    if (d > o.inkDelta) ink[i] = 1;
  }

  // Componentes conectados (8 vecinos).
  const label = new Int32Array(w * h);
  const queue = new Int32Array(w * h);
  const comps: Component[] = [];
  for (let start = 0; start < w * h; start++) {
    if (!ink[start] || label[start]) continue;
    const id = comps.length + 1;
    const c: Component = { id, x0: w, y0: h, x1: 0, y1: 0, count: 0 };
    let head = 0, tail = 0;
    queue[tail++] = start;
    label[start] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % w, y = (i / w) | 0;
      c.count++;
      if (x < c.x0) c.x0 = x; if (x > c.x1) c.x1 = x; if (y < c.y0) c.y0 = y; if (y > c.y1) c.y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          const j = yy * w + xx;
          if (ink[j] && !label[j]) { label[j] = id; queue[tail++] = j; }
        }
      }
    }
    comps.push(c);
  }

  // Zonas que juntan varias viñetas separadas por un hueco fino (o tocándose en un punto): se parten
  // por sus filas o columnas casi vacías que las cruzan de lado a lado (corte X-Y sobre la zona). En
  // una viñeta con marco eso no pasa nunca: cada fila tiene tinta en los dos bordes del marco.
  const split = (c: Component, depth: number): Component[] => {
    if (depth > 6) return [c];
    for (const axis of ['y', 'x'] as const) {
      const [a0, a1, b0, b1] = axis === 'y' ? [c.y0, c.y1, c.x0, c.x1] : [c.x0, c.x1, c.y0, c.y1];
      // Hueco: casi sin tinta y, sobre todo, sin tinta en los extremos (donde estaría el marco).
      const span = b1 - b0 + 1;
      const edge = Math.max(2, Math.round(span * 0.02));
      const thr = Math.max(1, 0.03 * span);
      const gutter = new Uint8Array(a1 - a0 + 1);
      for (let a = a0; a <= a1; a++) {
        let n = 0, ends = false;
        for (let b = b0; b <= b1; b++) {
          if (label[axis === 'y' ? a * w + b : b * w + a] !== c.id) continue;
          n++;
          if (b - b0 < edge || b1 - b < edge) ends = true;
        }
        gutter[a - a0] = n <= thr && !ends ? 1 : 0;
      }
      const segs: [number, number][] = [];
      let start = -1;
      for (let i = 0; i < gutter.length; i++) {
        if (!gutter[i]) { if (start < 0) start = i; }
        else if (start >= 0) { segs.push([start, i - 1]); start = -1; }
      }
      if (start >= 0) segs.push([start, gutter.length - 1]);
      if (segs.length < 2) continue;
      // Cada trozo, con su caja ajustada a su tinta.
      const parts = segs.map(([s0, s1]) => {
        const p: Component = { id: c.id, x0: w, y0: h, x1: 0, y1: 0, count: 0 };
        const [ya, yb, xa, xb] = axis === 'y' ? [a0 + s0, a0 + s1, b0, b1] : [b0, b1, a0 + s0, a0 + s1];
        for (let y = ya; y <= yb; y++) for (let x = xa; x <= xb; x++) if (label[y * w + x] === c.id) {
          p.count++;
          if (x < p.x0) p.x0 = x; if (x > p.x1) p.x1 = x; if (y < p.y0) p.y0 = y; if (y > p.y1) p.y1 = y;
        }
        return p;
      }).filter((p) => p.count > 0);
      return parts.flatMap((p) => split(p, depth + 1));
    }
    return [c];
  };

  // Candidatas: tamaño mínimo, y fuera las que están dentro de otra.
  const bigEnough = (c: Component) => {
    const cw = c.x1 - c.x0 + 1, ch = c.y1 - c.y0 + 1;
    return cw >= o.minSide * w && ch >= o.minSide * h && cw * ch >= o.minArea * w * h;
  };
  let cands = comps.filter(bigEnough).flatMap((c) => split(c, 0)).filter(bigEnough);
  const inside = (a: Component, b: Component) => {
    const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1), iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
    return ix * iy >= 0.9 * (a.x1 - a.x0 + 1) * (a.y1 - a.y0 + 1);
  };
  // Un marco que rodea toda la página (con varias viñetas dentro que la llenan) no es una viñeta.
  const area = (c: Component) => (c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1);
  cands = cands.filter((a) => {
    if (area(a) < 0.8 * w * h) return true;
    const within = cands.filter((b) => b !== a && inside(b, a));
    return !(within.length >= 2 && within.reduce((n, b) => n + area(b), 0) >= 0.5 * area(a));
  });
  cands = cands.filter((a) => !cands.some((b) => b !== a && (b.x1 - b.x0) * (b.y1 - b.y0) > (a.x1 - a.x0) * (a.y1 - a.y0) && inside(a, b)));

  // Forma: rectángulo si la envolvente llena su caja; si no, polígono simplificado.
  const shapes: Shape[] = cands.map((c) => {
    const pts: [number, number][] = [];
    for (let y = c.y0; y <= c.y1; y++) {
      let lx = -1, rx = -1;
      for (let x = c.x0; x <= c.x1; x++) if (label[y * w + x] === c.id) { if (lx < 0) lx = x; rx = x; }
      if (lx >= 0) { pts.push([lx, y], [rx + 1, y], [lx, y + 1], [rx + 1, y + 1]); }
    }
    const hp = hull(pts);
    const boxArea = (c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1);
    const rect = (): Shape => {
      const x = r4(clamp01(c.x0 / w)), y = r4(clamp01(c.y0 / h));
      return { type: 'rect', x, y, w: r4(r4(clamp01((c.x1 + 1) / w)) - x), h: r4(r4(clamp01((c.y1 + 1) / h)) - y) };
    };
    if (hp.length < 3 || polyArea(hp) / boxArea >= o.rectFill) return rect();
    const simple = simplify(hp, Math.hypot(w, h) * 0.012);
    if (simple.length < 3) return rect();
    return { type: 'polygon', points: simple.map(([x, y]) => [r4(clamp01(x / w)), r4(clamp01(y / h))] as [number, number]) };
  });
  return orderPanels(shapes, readingDirection);
}

/** Caja de una forma (en coordenadas normalizadas). */
function box(s: Shape): { x0: number; y0: number; x1: number; y1: number } {
  if (s.type === 'rect') return { x0: s.x, y0: s.y, x1: s.x + s.w, y1: s.y + s.h };
  if (s.type === 'ellipse') return { x0: s.cx - s.rx, y0: s.cy - s.ry, x1: s.cx + s.rx, y1: s.cy + s.ry };
  const xs = s.points.map((p) => p[0]), ys = s.points.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

/**
 * Orden de lectura por cortes recursivos (X-Y cut): la página se parte por los huecos horizontales
 * (filas, de arriba abajo) y, dentro de cada fila, por los verticales (columnas, en el sentido de
 * lectura), y así sucesivamente. Resuelve composiciones que un orden simple por filas no sabe, como
 * una columna alta junto a varias viñetas apiladas. Se toleran pequeños solapes (viñetas inclinadas).
 */
export function orderPanels<T extends Shape>(shapes: T[], readingDirection: ReadingDirection = 'ltr', tolerance = 0.02): T[] {
  type Item = { s: T; b: ReturnType<typeof box> };
  const groups = (items: Item[], axis: 'x' | 'y'): Item[][] => {
    const a0 = axis === 'y' ? 'y0' : 'x0', a1 = axis === 'y' ? 'y1' : 'x1';
    const sorted = [...items].sort((p, q) => p.b[a0] - q.b[a0]);
    const out: Item[][] = [];
    let end = -Infinity;
    for (const it of sorted) {
      if (it.b[a0] + tolerance < end && out.length) { out[out.length - 1].push(it); end = Math.max(end, it.b[a1]); }
      else { out.push([it]); end = it.b[a1]; }
    }
    return out;
  };
  const order = (items: Item[], depth: number): Item[] => {
    if (items.length <= 1 || depth > 12) return items;
    const rows = groups(items, 'y');
    if (rows.length > 1) return rows.flatMap((r) => order(r, depth + 1));
    const cols = groups(items, 'x');
    if (cols.length > 1) {
      const sortedCols = readingDirection === 'rtl' ? [...cols].reverse() : cols;
      return sortedCols.flatMap((c) => order(c, depth + 1));
    }
    // Sin cortes limpios (viñetas encajadas): por el centro, de arriba abajo y en el sentido de lectura.
    const cx = (it: Item) => (it.b.x0 + it.b.x1) / 2, cy = (it: Item) => (it.b.y0 + it.b.y1) / 2;
    return [...items].sort((p, q) => (Math.abs(cy(p) - cy(q)) > 0.1 ? cy(p) - cy(q) : readingDirection === 'rtl' ? cx(q) - cx(p) : cx(p) - cx(q)));
  };
  return order(shapes.map((s) => ({ s, b: box(s) })), 0).map((it) => it.s);
}
