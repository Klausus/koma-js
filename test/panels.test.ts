// Detección de viñetas en páginas sintéticas y orden de lectura (X-Y cut).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectPanels, orderPanels, type Pixels, type Shape } from '../src/index.ts';

/** Página de 600×900 con fondo y viñetas (marco de 3 px y dibujo dentro). */
function page(panels: ([number, number, number, number] | [number, number, number, number, 'marco'] | [number, number][])[], bg = 255, ink = 0): Pixels {
  const w = 600, h = 900, data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([bg, bg, bg, 255], i * 4);
  const set = (x: number, y: number) => { if (x >= 0 && y >= 0 && x < w && y < h) data.set([ink, ink, ink, 255], (y * w + x) * 4); };
  for (const p of panels) {
    if ((p.length === 4 || p.length === 5) && typeof p[0] === 'number') {
      const [x, y, pw, ph] = p as [number, number, number, number];
      const frameOnly = p.length === 5;
      for (let yy = y; yy < y + ph; yy++) for (let xx = x; xx < x + pw; xx++) {
        const edge = xx < x + 3 || xx >= x + pw - 3 || yy < y + 3 || yy >= y + ph - 3;
        const art = !frameOnly && (xx - x) % 37 < 2 && (yy - y) % 23 < 12; // algo de "dibujo" suelto dentro
        if (edge || art) set(xx, yy);
      }
    } else {
      // Polígono relleno de contorno grueso.
      const pts = p as [number, number][];
      const inPoly = (x: number, y: number) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (inPoly(x, y) && (!inPoly(x - 4, y) || !inPoly(x + 4, y) || !inPoly(x, y - 4) || !inPoly(x, y + 4) || (x % 29 < 2))) set(x, y);
    }
  }
  return { width: w, height: h, data };
}
const near = (a: number, b: number, t = 0.012) => Math.abs(a - b) <= t;
const rect = (s: Shape) => { assert.equal(s.type, 'rect'); return s as Extract<Shape, { type: 'rect' }>; };

test('rejilla clásica: una fila ancha y dos viñetas debajo, en los dos sentidos de lectura', () => {
  const pg = page([[30, 30, 540, 300], [30, 360, 255, 500], [315, 360, 255, 500]]);
  const ltr = detectPanels(pg, 'ltr').map(rect);
  assert.equal(ltr.length, 3);
  assert.ok(near(ltr[0].x, 0.05) && near(ltr[0].w, 0.9) && near(ltr[0].y, 30 / 900), JSON.stringify(ltr[0]));
  assert.ok(ltr[1].x < ltr[2].x, 'izquierda a derecha');
  const rtl = detectPanels(pg, 'rtl').map(rect);
  assert.ok(rtl[1].x > rtl[2].x, 'derecha a izquierda');
});

test('X-Y cut: columna alta junto a dos viñetas apiladas (un orden por filas fallaría)', () => {
  const pg = page([[30, 30, 260, 840], [320, 30, 250, 400], [320, 460, 250, 410]]);
  const rtl = detectPanels(pg, 'rtl').map(rect);
  // Manga: primero la columna derecha (arriba y abajo), después la alta de la izquierda.
  assert.deepEqual(rtl.map((s) => [s.x > 0.5, s.y < 0.4]), [[true, true], [true, false], [false, true]]);
  const ltr = detectPanels(pg, 'ltr').map(rect);
  assert.deepEqual(ltr.map((s) => [s.x > 0.5, s.y < 0.4]), [[false, true], [true, true], [true, false]]);
});

test('viñeta inclinada → polígono; fondo negro; marco alrededor de toda la página', () => {
  const slanted = detectPanels(page([[30, 30, 540, 300], [[30, 360], [570, 420], [570, 870], [30, 870]]]), 'ltr');
  assert.equal(slanted.length, 2);
  assert.equal(slanted[1].type, 'polygon');
  const poly = slanted[1] as Extract<Shape, { type: 'polygon' }>;
  assert.ok(poly.points.length >= 3 && poly.points.length <= 8, JSON.stringify(poly));
  assert.equal(detectPanels(page([[30, 30, 540, 400], [30, 460, 540, 410]], 0, 255), 'ltr').length, 2, 'fondo negro y tinta blanca');
  // Marco de página: un rectángulo exterior que contiene las viñetas.
  const framed = page([[5, 5, 590, 890, 'marco'], [40, 40, 520, 380], [40, 460, 520, 400]]);
  assert.equal(detectPanels(framed, 'ltr').length, 2);
});

test('una página sin viñetas no da nada; los textos sueltos pequeños se ignoran', () => {
  assert.deepEqual(detectPanels(page([]), 'ltr'), []);
  assert.equal(detectPanels(page([[30, 30, 540, 840], [280, 880, 20, 12]]), 'ltr').length, 1, 'el número de página no es una viñeta');
});

test('orderPanels con solapes pequeños (viñetas inclinadas)', () => {
  const r = (x: number, y: number, w: number, h: number): Shape => ({ type: 'rect', x, y, w, h });
  const shapes = [r(0, 0.51, 0.5, 0.49), r(0.5, 0, 0.5, 0.52), r(0, 0, 0.5, 0.5), r(0.5, 0.5, 0.5, 0.5)];
  assert.deepEqual(orderPanels(shapes, 'ltr').map((s) => shapes.indexOf(s)), [2, 1, 0, 3]);
  assert.deepEqual(orderPanels(shapes, 'rtl').map((s) => shapes.indexOf(s)), [1, 2, 3, 0]);
});
