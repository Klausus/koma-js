// Una página (o una zona) con sus viñetas y regiones de texto dibujadas encima y numeradas en orden de
// lectura, para revisarlas a ojo: es lo que ve una IA por el servidor MCP. Viñetas en rojo, textos en
// azul (la seleccionada, más gruesa). Sin dependencias: dibuja sobre los píxeles.
import { bbox } from './geometry.ts';
import type { Pixels } from './pixels.ts';
import { resizeArea } from './transform.ts';
import type { Page, Shape } from './types.ts';

export interface OverlayOptions {
  /** Qué dibujar encima. */
  show?: 'panels' | 'texts' | 'both' | 'none';
  /** Zona de la página que se ve (0–1); por defecto, entera. */
  zone?: { x: number; y: number; w: number; h: number };
  /** Lado mayor de la imagen resultante, en píxeles. */
  maxSize?: number;
  /** Viñeta o texto que se resalta. */
  highlight?: string;
}

type Rgb = [number, number, number];
const PANEL: Rgb = [225, 40, 40], TEXT: Rgb = [30, 100, 235], WHITE: Rgb = [255, 255, 255];

/** Cifras de 3×5 para los números de orden. */
const DIGITS = ['111101101101111', '010110010010111', '111001111100111', '111001111001111', '101101111001001', '111100111001111', '111100111101111', '111001001001001', '111101111101111', '111101111001111'];

class Canvas {
  readonly px: Pixels;
  constructor(px: Pixels) { this.px = px; }
  set(x: number, y: number, c: Rgb, a = 1) {
    x = Math.round(x); y = Math.round(y);
    if (x < 0 || y < 0 || x >= this.px.width || y >= this.px.height) return;
    const i = (y * this.px.width + x) * 4, d = this.px.data;
    d[i] = d[i] * (1 - a) + c[0] * a; d[i + 1] = d[i + 1] * (1 - a) + c[1] * a; d[i + 2] = d[i + 2] * (1 - a) + c[2] * a; d[i + 3] = 255;
  }
  rect(x0: number, y0: number, w: number, h: number, c: Rgb, a = 1) {
    for (let y = Math.floor(y0); y < y0 + h; y++) for (let x = Math.floor(x0); x < x0 + w; x++) this.set(x, y, c, a);
  }
  dot(x: number, y: number, r: number, c: Rgb) { this.rect(x - r, y - r, 2 * r + 1, 2 * r + 1, c); }
  line(x0: number, y0: number, x1: number, y1: number, r: number, c: Rgb) {
    const n = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
    for (let k = 0; k <= n; k++) this.dot(x0 + ((x1 - x0) * k) / n, y0 + ((y1 - y0) * k) / n, r, c);
  }
  /** Número en una etiqueta del color dado, con la esquina superior izquierda en (x, y). */
  label(text: string, x: number, y: number, s: number, c: Rgb) {
    const w = text.length * 4 * s + s, h = 7 * s;
    x = Math.max(0, Math.min(this.px.width - w, x)); y = Math.max(0, Math.min(this.px.height - h, y));
    this.rect(x, y, w, h, c);
    [...text].forEach((ch, k) => {
      const g = DIGITS[Number(ch)] ?? '';
      for (let i = 0; i < 15; i++) if (g[i] === '1') this.rect(x + s + k * 4 * s + (i % 3) * s, y + s + Math.floor(i / 3) * s, s, s, WHITE);
    });
  }
}

/** Contorno de una forma (normalizada a la página) en coordenadas de la imagen resultante. */
function outline(s: Shape, map: (x: number, y: number) => [number, number]): [number, number][] {
  if (s.type === 'rect') return [[s.x, s.y], [s.x + s.w, s.y], [s.x + s.w, s.y + s.h], [s.x, s.y + s.h]].map(([x, y]) => map(x, y));
  if (s.type === 'ellipse') return Array.from({ length: 72 }, (_, k) => map(s.cx + s.rx * Math.cos((k / 72) * 2 * Math.PI), s.cy + s.ry * Math.sin((k / 72) * 2 * Math.PI)));
  return s.points.map(([x, y]) => map(x, y));
}

/** Dibuja la página (o una zona) con lo marcado encima. */
export function renderOverlay(px: Pixels, page: Page, o: OverlayOptions = {}): Pixels {
  const show = o.show ?? 'both';
  const z = o.zone ?? { x: 0, y: 0, w: 1, h: 1 };
  const sx = Math.max(0, Math.floor(z.x * px.width)), sy = Math.max(0, Math.floor(z.y * px.height));
  const sw = Math.max(1, Math.min(px.width - sx, Math.round(z.w * px.width))), sh = Math.max(1, Math.min(px.height - sy, Math.round(z.h * px.height)));
  // Recorte.
  const crop = new Uint8Array(sw * sh * 4);
  for (let y = 0; y < sh; y++) crop.set(px.data.subarray(((sy + y) * px.width + sx) * 4, ((sy + y) * px.width + sx + sw) * 4), y * sw * 4);
  const max = o.maxSize ?? 1400;
  const k = Math.min(1, max / Math.max(sw, sh));
  const out = resizeArea({ width: sw, height: sh, data: crop }, Math.max(1, Math.round(sw * k)), Math.max(1, Math.round(sh * k)));
  const img: Pixels = { width: out.width, height: out.height, data: out === px ? new Uint8Array(out.data) : out.data };
  if (show === 'none') return img;
  const cv = new Canvas(img);
  const map = (x: number, y: number): [number, number] => [((x * px.width - sx) * img.width) / sw, ((y * px.height - sy) * img.height) / sh];
  const thick = Math.max(1, Math.round(Math.max(img.width, img.height) / 500));
  const s = Math.max(2, Math.round(Math.max(img.width, img.height) / 260));
  const draw = (items: { id: string; shape: Shape }[], c: Rgb, where: 'corner' | 'top') => items.forEach((it, i) => {
    const pts = outline(it.shape, map);
    const r = it.id === o.highlight ? thick * 2 + 1 : thick;
    pts.forEach((p, j) => { const q = pts[(j + 1) % pts.length]; cv.line(p[0], p[1], q[0], q[1], r, c); });
    const b = bbox(it.shape, { overflow: true });
    const [lx, ly] = where === 'corner' ? map(b.x, b.y) : map(b.x + b.w / 2, b.y);
    cv.label(String(i + 1), where === 'corner' ? lx + thick : lx - s * 2, ly + (where === 'corner' ? thick : -s * 3.5), s, c);
  });
  if (show === 'panels' || show === 'both') draw(page.panels ?? [], PANEL, 'corner');
  if (show === 'texts' || show === 'both') draw(page.texts ?? [], TEXT, 'top');
  return img;
}
