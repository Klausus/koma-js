// Geometría de las formas (spec §3) y de la tira vertical (spec §6.5).
import type { Shape } from './types.ts';

export interface Box { x: number; y: number; w: number; h: number }
export interface Extent { x0: number; y0: number; x1: number; y1: number }

/** Extensión sin recortar de una forma. */
export function extent(s: Shape): Extent {
  switch (s.type) {
    case 'rect':
      return { x0: s.x, y0: s.y, x1: s.x + s.w, y1: s.y + s.h };
    case 'ellipse':
      return { x0: s.cx - s.rx, y0: s.cy - s.ry, x1: s.cx + s.rx, y1: s.cy + s.ry };
    case 'polygon': {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const [x, y] of s.points) {
        x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
      }
      return { x0, y0, x1, y1 };
    }
  }
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Rectángulo contenedor (spec §3.2), recortado a [0, 1]. Con `overflow: true` no se recorta por
 * abajo (desbordamiento de la tira vertical, spec §6.5.1).
 */
export function bbox(s: Shape, opts: { overflow?: boolean } = {}): Box {
  const e = extent(s);
  const x0 = clamp01(e.x0), x1 = clamp01(e.x1), y0 = clamp01(e.y0);
  const y1 = opts.overflow ? Math.max(0, e.y1) : clamp01(e.y1);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** ¿Está el punto (normalizado) dentro de la forma? */
export function contains(s: Shape, x: number, y: number): boolean {
  switch (s.type) {
    case 'rect':
      return x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h;
    case 'ellipse':
      return ((x - s.cx) / s.rx) ** 2 + ((y - s.cy) / s.ry) ** 2 <= 1;
    case 'polygon': {
      let inside = false;
      const p = s.points;
      for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
        if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) {
          inside = !inside;
        }
      }
      return inside;
    }
  }
}

export interface StripLayout {
  /** Alto de cada tramo, escalado al ancho del primero. */
  heights: number[];
  /** Posición donde empieza cada tramo. */
  starts: number[];
  /** Alto total de la tira. */
  total: number;
}

/** Disposición de la tira vertical: tramos pegados y escalados al ancho del primero (spec §6.5). */
export function stripLayout(pages: { width: number; height: number }[]): StripLayout {
  const W = pages[0]?.width ?? 1;
  const heights = pages.map((p) => p.height * (W / p.width));
  const starts: number[] = [];
  let acc = 0;
  for (const h of heights) { starts.push(acc); acc += h; }
  return { heights, starts, total: acc };
}

/** Posición en la tira de la coordenada `y` de la página `index` (spec §6.5.1). */
export function stripY(layout: StripLayout, index: number, y: number): number {
  return layout.starts[index] + y * layout.heights[index];
}
