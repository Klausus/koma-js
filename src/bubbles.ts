// Detección de bocadillos (y cartelas) en una página: regiones de texto que el editor propone y el
// usuario corrige. Universal y sin dependencias: recibe los píxeles ya decodificados.
//
// Método: un bocadillo es una zona clara, cerrada por un contorno, con letras dentro. Se buscan las
// zonas claras conectadas (4 vecinos, para que un contorno fino en diagonal siga separando); se
// descartan las que tocan el borde de la página (calles entre viñetas, fondo), las enormes y las
// diminutas, y las poco compactas. Se rellenan sus huecos: lo oscuro que queda dentro es el texto, y
// tiene que parecerlo (varias manchas pequeñas de tamaño parecido, sin manchas grandes de dibujo).
// La forma sale como elipse, rectángulo (cartela) o polígono.
//
// Límites conocidos: los bocadillos abiertos (sin contorno, o que se funden con la calle) y los de
// fondo oscuro con letras claras no se detectan; una zona clara del dibujo con trazos pequeños puede
// confundirse con un bocadillo.
import type { Pixels } from './pixels.ts';
import type { Shape } from './types.ts';
import { resizeArea } from './transform.ts';
import { hull, polyArea, simplify } from './panels.ts';

export interface BubbleDetectionOptions {
  /** Ancho al que se reduce la página (las letras tienen que seguir viéndose). */
  width: number;
  /** Área mínima y máxima de un bocadillo, en fracción del área de la página. */
  minArea: number;
  maxArea: number;
  /** Cuánto más oscuro que el blanco del papel (0–255) puede ser el interior de un bocadillo. */
  whiteDelta: number;
  /** Mínimo de letras (manchas oscuras pequeñas) dentro. */
  minGlyphs: number;
  /**
   * Altura de letra del rotulado, en fracción del ancho de la página, medida en otras páginas del
   * mismo libro. Solo se usa si la página no tiene bocadillos claros de los que tomarla.
   */
  letterHeight?: number;
  /** Para ajustar el detector: recibe las medidas de cada zona candidata y si se aceptó. */
  onCandidate?: (c: Record<string, number | string | boolean>) => void;
}

export const DEFAULT_BUBBLE_DETECTION: BubbleDetectionOptions = { width: 1000, minArea: 0.0006, maxArea: 0.12, whiteDelta: 40, minGlyphs: 3 };

export interface DetectedBubble {
  shape: Shape;
  /** Tipo probable: `caption` si es rectangular, `speech` si no. */
  kind: 'speech' | 'caption';
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Bocadillos de una página, en coordenadas normalizadas (sin ordenar). */
export function detectBubbles(page: Pixels, options: Partial<BubbleDetectionOptions> = {}): DetectedBubble[] {
  return analyseBubbles(page, options).bubbles;
}

/**
 * Igual, y además la altura de letra del rotulado medida en la página (fracción del ancho), para
 * pasarla a las páginas siguientes del mismo libro.
 */
export function analyseBubbles(page: Pixels, options: Partial<BubbleDetectionOptions> = {}): { bubbles: DetectedBubble[]; letterHeight?: number } {
  const o = { ...DEFAULT_BUBBLE_DETECTION, ...options };
  const px = page.width > o.width ? resizeArea(page, o.width, Math.max(1, Math.round((page.height * o.width) / page.width))) : page;
  const { width: w, height: h, data } = px;
  const n = w * h;

  // Luminancia y blanco del papel (percentil 97: lo más claro de la página).
  const lum = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const v = (data[i * 4] * 299 + data[i * 4 + 1] * 587 + data[i * 4 + 2] * 114) / 1000 | 0;
    lum[i] = v; hist[v]++;
  }
  let acc = 0, paper = 255;
  for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.03) { paper = v; break; } }
  const bright = Math.max(150, paper - o.whiteDelta);
  const dark = Math.max(40, paper - 110);

  // Zonas claras conectadas (4 vecinos).
  const label = new Int32Array(n);
  const queue = new Int32Array(n);
  const found: { bubble: DetectedBubble; medH: number; strong: boolean; box: { x0: number; y0: number; x1: number; y1: number } }[] = [];
  const pageArea = n;
  let next = 0;
  for (let start = 0; start < n; start++) {
    if (label[start] || lum[start] < bright) continue;
    const id = ++next;
    let head = 0, tail = 0, count = 0, edge = false;
    let x0 = w, y0 = h, x1 = 0, y1 = 0;
    queue[tail++] = start; label[start] = id;
    while (head < tail) {
      const i = queue[head++];
      const x = i % w, y = (i / w) | 0;
      count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) edge = true;
      if (x > 0 && !label[i - 1] && lum[i - 1] >= bright) { label[i - 1] = id; queue[tail++] = i - 1; }
      if (x < w - 1 && !label[i + 1] && lum[i + 1] >= bright) { label[i + 1] = id; queue[tail++] = i + 1; }
      if (y > 0 && !label[i - w] && lum[i - w] >= bright) { label[i - w] = id; queue[tail++] = i - w; }
      if (y < h - 1 && !label[i + w] && lum[i + w] >= bright) { label[i + w] = id; queue[tail++] = i + w; }
    }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
    if (edge || count < pageArea * o.minArea * 0.5 || bw * bh > pageArea * o.maxArea * 1.6) continue;
    if (bw < w * 0.02 || bh < w * 0.02) continue;
    const b = analyse(id, x0, y0, x1, y1);
    if (b) found.push({ ...b, box: { x0, y0, x1, y1 } });
  }

  // El rotulado de una página tiene un tamaño de letra: el de los bocadillos más claros (muchas letras
  // en líneas). Las zonas del dibujo que parecen bocadillos (caras, ropa) tienen "letras" más pequeñas.
  const strongH = found.filter((c) => c.strong).map((c) => c.medH).sort((a, b) => a - b);
  // El rotulado normal es el más pequeño de los claros (los gritos se rotulan más grandes, hasta el doble).
  // Manda la propia página; la altura de otras páginas del libro solo se usa si esta no tiene ninguno claro.
  const own = strongH.length ? strongH[Math.floor((strongH.length - 1) / 4)] : undefined;
  const ref = own ?? (o.letterHeight ? o.letterHeight * w : undefined);
  const kept = found.filter((c) => (ref ? c.medH >= ref * 0.75 && c.medH <= ref * 2.2 : c.strong));
  // Lo que queda dentro de otro bocadillo (el hueco de una letra grande, un bocadillo dentro de otro).
  const area = (b: { x0: number; y0: number; x1: number; y1: number }) => (b.x1 - b.x0) * (b.y1 - b.y0);
  const bubbles = kept.filter((c) => !kept.some((d) => d !== c && d.box.x0 <= c.box.x0 && d.box.y0 <= c.box.y0 && d.box.x1 >= c.box.x1 && d.box.y1 >= c.box.y1 && area(d.box) > area(c.box))).map((c) => c.bubble);
  return { bubbles, letterHeight: own !== undefined ? r4(own / w) : o.letterHeight };

  /** ¿Es la zona clara `id` un bocadillo? Rellena sus huecos y mira si lo oscuro de dentro es texto. */
  function analyse(id: number, x0: number, y0: number, x1: number, y1: number): { bubble: DetectedBubble; medH: number; strong: boolean } | undefined {
    const bw = x1 - x0 + 3, bh = y1 - y0 + 3; // con un píxel de margen alrededor
    const at = (x: number, y: number) => (y - y0 + 1) * bw + (x - x0 + 1);
    // 0 = sin ver, 1 = fuera, 2 = la zona clara
    const m = new Uint8Array(bw * bh);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (label[y * w + x] === id) m[at(x, y)] = 2;
    // Lo de fuera: lo alcanzable desde el margen sin cruzar la zona clara.
    const q = new Int32Array(bw * bh);
    let head = 0, tail = 0;
    for (let x = 0; x < bw; x++) { q[tail++] = x; q[tail++] = (bh - 1) * bw + x; m[x] = 1; m[(bh - 1) * bw + x] = 1; }
    for (let y = 1; y < bh - 1; y++) { q[tail++] = y * bw; q[tail++] = y * bw + bw - 1; m[y * bw] = 1; m[y * bw + bw - 1] = 1; }
    while (head < tail) {
      const i = q[head++];
      const x = i % bw, y = (i / bw) | 0;
      for (const j of [x > 0 ? i - 1 : -1, x < bw - 1 ? i + 1 : -1, y > 0 ? i - bw : -1, y < bh - 1 ? i + bw : -1]) {
        if (j >= 0 && m[j] === 0) { m[j] = 1; q[tail++] = j; }
      }
    }
    // Relleno = zona clara + huecos (lo que no es fuera).
    let filled = 0;
    for (let i = 0; i < m.length; i++) if (m[i] !== 1) filled++;
    if (filled < pageArea * o.minArea || filled > pageArea * o.maxArea) return;

    // Compacto: casi convexo (la cola del bocadillo resta un poco).
    const border: [number, number][] = [];
    for (let y = 0; y < bh; y++) {
      let first = -1, last = -1;
      for (let x = 0; x < bw; x++) if (m[y * bw + x] !== 1) { if (first < 0) first = x; last = x; }
      if (first >= 0) { border.push([first, y], [last + 1, y], [first, y + 1], [last + 1, y + 1]); }
    }
    const hl = hull(border);
    const hullArea = polyArea(hl);
    const convex = filled / hullArea;

    // Contorno: lo que rodea la zona por fuera, ¿es oscuro? (un bocadillo tiene línea alrededor).
    let ring = 0, ringDark = 0;
    for (let y = 1; y < bh - 1; y++) for (let x = 1; x < bw - 1; x++) {
      const i = y * bw + x;
      if (m[i] !== 1) continue;
      if (m[i - 1] === 2 || m[i + 1] === 2 || m[i - bw] === 2 || m[i + bw] === 2) {
        ring++;
        if (lum[(y + y0 - 1) * w + (x + x0 - 1)] < dark + 40) ringDark++;
      }
    }

    // Lo oscuro de dentro (los huecos), en manchas: tienen que parecer letras.
    const glyphs: { x0: number; y0: number; x1: number; y1: number; h: number; w: number; count: number }[] = [];
    let holeArea = 0, darkArea = 0;
    for (let s0 = 0; s0 < m.length; s0++) {
      if (m[s0] !== 0) continue;
      let gh = 0, gt = 0, gx0 = bw, gy0 = bh, gx1 = 0, gy1 = 0, c = 0, d = 0;
      q[gt++] = s0; m[s0] = 3;
      while (gh < gt) {
        const i = q[gh++];
        const x = i % bw, y = (i / bw) | 0;
        c++;
        if (lum[(y + y0 - 1) * w + (x + x0 - 1)] < dark) d++;
        if (x < gx0) gx0 = x; if (x > gx1) gx1 = x; if (y < gy0) gy0 = y; if (y > gy1) gy1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
          const j = yy * bw + xx;
          if (m[j] === 0) { m[j] = 3; q[gt++] = j; }
        }
      }
      holeArea += c; darkArea += d;
      glyphs.push({ x0: gx0, y0: gy0, x1: gx1, y1: gy1, h: gy1 - gy0 + 1, w: gx1 - gx0 + 1, count: c });
    }
    const innerH = y1 - y0 + 1, innerW = x1 - x0 + 1;
    const big = glyphs.some((g) => g.h > innerH * 0.6 && g.w > innerW * 0.6);
    const letters = glyphs.filter((g) => g.h >= 3 && g.h <= Math.max(innerH * 0.5, 4) && g.w <= innerW * 0.6);
    const hs = letters.map((g) => g.h).sort((a, b) => a - b);
    const med = hs[hs.length >> 1] ?? 0;
    const similar = letters.filter((g) => g.h >= med * 0.5 && g.h <= med * 2).length;
    // Letras en líneas (o columnas, en vertical): agrupadas por su centro, con poco hueco entre ellas.
    const lined = (axis: 'x' | 'y') => {
      const c = (g: typeof letters[number]) => (axis === 'y' ? (g.y0 + g.y1) / 2 : (g.x0 + g.x1) / 2);
      const along = (g: typeof letters[number]) => (axis === 'y' ? [g.x0, g.x1] : [g.y0, g.y1]);
      const sorted = [...letters].sort((a, b) => c(a) - c(b));
      const lines: (typeof letters)[] = [];
      for (const g of sorted) {
        const line = lines.find((l) => Math.abs(c(l[0]) - c(g)) <= med * 0.6);
        if (line) line.push(g); else lines.push([g]);
      }
      let inLines = 0;
      for (const l of lines) {
        if (l.length < 2) continue;
        const seg = l.map(along).sort((a, b) => a[0] - b[0]);
        // Trozos de línea con huecos pequeños entre letras.
        let run = 1;
        for (let i = 1; i < seg.length; i++) {
          if (seg[i][0] - seg[i - 1][1] <= med * 2.2) run++; else { if (run >= 2) inLines += run; run = 1; }
        }
        if (run >= 2) inLines += run;
      }
      return inLines;
    };
    const inLines = letters.length ? Math.max(lined('y'), lined('x')) : 0;
    const f = {
      cx: r4((x0 + x1) / 2 / w), cy: r4((y0 + y1) / 2 / h), convex: r4(convex), ring: r4(ring ? ringDark / ring : 0),
      holes: r4(holeArea / filled), darkness: r4(holeArea ? darkArea / holeArea : 0), letters: letters.length, glyphs: glyphs.length,
      similar: r4(letters.length ? similar / letters.length : 0), lined: r4(letters.length ? inLines / letters.length : 0), medH: med, relH: r4(med / innerH), big,
    };
    const ok = !big && convex >= 0.75 && f.holes <= 0.5 && f.holes >= 0.015 && f.darkness >= 0.5 && letters.length >= o.minGlyphs
      && similar >= Math.max(o.minGlyphs, letters.length * 0.5) && f.lined >= 0.5;
    // Claramente texto: muchas letras, casi todas en líneas, de trazo negro.
    const strong = ok && letters.length >= 8 && f.lined >= 0.85 && f.darkness >= 0.55;
    o.onCandidate?.({ ...f, ok, strong });
    if (!ok) return;

    // Forma: rectángulo, elipse o polígono.
    const X = (x: number) => r4(Math.min(1, Math.max(0, (x + x0 - 1) / w)));
    const Y = (y: number) => r4(Math.min(1, Math.max(0, (y + y0 - 1) / h)));
    let fx0 = bw, fy0 = bh, fx1 = 0, fy1 = 0;
    for (const [x, y] of border) { if (x < fx0) fx0 = x; if (x > fx1) fx1 = x; if (y < fy0) fy0 = y; if (y > fy1) fy1 = y; }
    const boxArea = (fx1 - fx0) * (fy1 - fy0);
    if (filled / boxArea >= 0.93) {
      return { medH: med, strong, bubble: { kind: 'caption', shape: { type: 'rect', x: X(fx0), y: Y(fy0), w: r4(X(fx1) - X(fx0)), h: r4(Y(fy1) - Y(fy0)) } } };
    }
    // Elipse: casi todo lo relleno está dentro de la elipse inscrita y la llena.
    const cx = (fx0 + fx1) / 2, cy = (fy0 + fy1) / 2, rx = (fx1 - fx0) / 2, ry = (fy1 - fy0) / 2;
    let inside = 0;
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      if (m[y * bw + x] === 1) continue;
      if (((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 <= 1) inside++;
    }
    const ellArea = Math.PI * rx * ry;
    if (inside / filled >= 0.95 && inside / ellArea >= 0.9) {
      return { medH: med, strong, bubble: { kind: 'speech', shape: { type: 'ellipse', cx: r4((X(fx0) + X(fx1)) / 2), cy: r4((Y(fy0) + Y(fy1)) / 2), rx: r4((X(fx1) - X(fx0)) / 2), ry: r4((Y(fy1) - Y(fy0)) / 2) } } };
    }
    const pts = simplify(hl, Math.max(1.5, Math.min(bw, bh) * 0.03), 12);
    return { medH: med, strong, bubble: { kind: 'speech', shape: { type: 'polygon', points: pts.map(([x, y]) => [X(x), Y(y)] as [number, number]) } } };
  }
}
