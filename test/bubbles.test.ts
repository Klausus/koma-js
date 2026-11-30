// Detección de bocadillos en páginas sintéticas: lo que es texto rodeado de blanco y contorno, sí;
// las calles, el fondo, las zonas claras sin letras y el dibujo grande, no.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectBubbles, type Pixels } from '../src/index.ts';

const W = 800, H = 1200;
function canvas(): { px: Pixels; set: (x: number, y: number, v: number) => void; get: (x: number, y: number) => number } {
  const data = new Uint8Array(W * H * 4).fill(255);
  const set = (x: number, y: number, v: number) => { if (x >= 0 && y >= 0 && x < W && y < H) data.set([v, v, v, 255], (y * W + x) * 4); };
  return { px: { width: W, height: H, data }, set, get: (x, y) => data[(y * W + x) * 4] };
}
/** Viñeta con marco negro y dibujo gris con rayado. */
function panel(c: ReturnType<typeof canvas>, x: number, y: number, w: number, h: number) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
    const edge = xx < x + 4 || xx >= x + w - 4 || yy < y + 4 || yy >= y + h - 4;
    c.set(xx, yy, edge ? 0 : (xx + yy) % 9 < 2 ? 60 : 150);
  }
}
/** Letras: rectangulitos negros en líneas, centradas en (cx, cy). */
function text(c: ReturnType<typeof canvas>, cx: number, cy: number, lines: number, perLine: number) {
  for (let l = 0; l < lines; l++) for (let k = 0; k < perLine; k++) {
    const x = cx - (perLine * 12) / 2 + k * 12, y = cy - (lines * 18) / 2 + l * 18;
    for (let yy = y; yy < y + 12; yy++) for (let xx = x; xx < x + 3; xx++) c.set(xx, yy, 0);
    for (let yy = y; yy < y + 3; yy++) for (let xx = x; xx < x + 8; xx++) c.set(xx, yy, 0);
  }
}
function ellipseBubble(c: ReturnType<typeof canvas>, cx: number, cy: number, rx: number, ry: number, withText = true) {
  for (let y = cy - ry - 4; y <= cy + ry + 4; y++) for (let x = cx - rx - 4; x <= cx + rx + 4; x++) {
    const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
    if (d <= 1) c.set(x, y, 255);
    else if (((x - cx) / (rx + 4)) ** 2 + ((y - cy) / (ry + 4)) ** 2 <= 1) c.set(x, y, 0);
  }
  if (withText) text(c, cx, cy, 3, 7);
}
function boxCaption(c: ReturnType<typeof canvas>, x: number, y: number, w: number, h: number) {
  for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) {
    const edge = xx < x + 3 || xx >= x + w - 3 || yy < y + 3 || yy >= y + h - 3;
    c.set(xx, yy, edge ? 0 : 255);
  }
  text(c, x + w / 2, y + h / 2, 2, 10);
}

test('bocadillo redondo con letras y cartela rectangular, dentro de viñetas', () => {
  const c = canvas();
  panel(c, 40, 40, 720, 520);
  panel(c, 40, 600, 720, 560);
  ellipseBubble(c, 520, 220, 120, 80);
  boxCaption(c, 80, 640, 220, 70);
  const found = detectBubbles(c.px);
  assert.equal(found.length, 2, JSON.stringify(found));
  const e = found.find((b) => b.shape.type === 'ellipse');
  assert.ok(e, 'el bocadillo sale como elipse');
  const s = e!.shape as Extract<typeof e.shape, { type: 'ellipse' }>;
  assert.ok(Math.abs(s.cx - 520 / W) < 0.01 && Math.abs(s.cy - 220 / H) < 0.01 && Math.abs(s.rx - 120 / W) < 0.01, JSON.stringify(s));
  const r = found.find((b) => b.kind === 'caption');
  assert.ok(r && r.shape.type === 'rect', 'la cartela sale como rectángulo');
});

test('no son bocadillos: calles, zonas blancas sin texto y zonas claras con un dibujo grande', () => {
  const c = canvas();
  panel(c, 40, 40, 720, 520);
  panel(c, 40, 600, 720, 560);
  ellipseBubble(c, 400, 300, 120, 80, false); // blanco y con contorno, pero sin letras
  // Zona clara con un dibujo grande dentro (una mancha que ocupa casi todo).
  ellipseBubble(c, 400, 880, 140, 100, false);
  for (let y = 820; y < 940; y++) for (let x = 300; x < 500; x++) c.set(x, y, 30);
  assert.deepEqual(detectBubbles(c.px), []);
});

test('bocadillo con cola y forma irregular: polígono', () => {
  const c = canvas();
  panel(c, 40, 40, 720, 1100);
  // Rombo ancho con contorno (forma de "grito") y letras.
  const pts = [[400, 300], [620, 420], [400, 540], [180, 420]];
  const inPoly = (x: number, y: number, k = 1) => { let ins = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i].map((v, n) => (v - [400, 420][n]) * k + [400, 420][n]), [xj, yj] = pts[j].map((v, n) => (v - [400, 420][n]) * k + [400, 420][n]); if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) ins = !ins; } return ins; };
  for (let y = 280; y < 560; y++) for (let x = 160; x < 640; x++) { if (inPoly(x, y)) c.set(x, y, 255); else if (inPoly(x, y, 1.04)) c.set(x, y, 0); }
  text(c, 400, 420, 3, 8);
  const found = detectBubbles(c.px);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.equal(found[0].shape.type, 'polygon');
});
