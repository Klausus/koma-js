// Detección de texto con un modelo: posproceso DB, trozos en las tiras altas, agrupación en regiones y
// combinación con los bocadillos. Con un «modelo» falso que marca rectángulos conocidos (sin descargas).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { benchmarkTextDet, combineTextDetections, dbBoxes, detectTextLines, detectTextRegions, groupTextLines, type DetectedBubble, type TextBox } from '../src/index.ts';

/** Modelo falso: probabilidad 0,9 dentro de unas cajas dadas en fracción de la página, 0 fuera. */
const fake = (boxes: { x: number; y: number; w: number; h: number }[], page: { y0: number; h: number }[] = []) => {
  let call = 0;
  return async (_: Float32Array, W: number, H: number) => {
    const tile = page[call++] ?? { y0: 0, h: 1 };
    const out = new Float32Array(W * H);
    for (const b of boxes) {
      const y0 = (b.y - tile.y0) / tile.h, y1 = (b.y + b.h - tile.y0) / tile.h;
      for (let y = Math.max(0, Math.floor(y0 * H)); y < Math.min(H, Math.ceil(y1 * H)); y++) for (let x = Math.floor(b.x * W); x < Math.ceil((b.x + b.w) * W); x++) out[y * W + x] = 0.97;
    }
    return out;
  };
};
const page = (w: number, h: number) => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(255) });

test('DB: cajas de las zonas de probabilidad alta, agrandadas, y sin las diminutas ni las flojas', () => {
  const W = 100, H = 50, p = new Float32Array(W * H);
  for (let y = 10; y < 20; y++) for (let x = 10; x < 60; x++) p[y * W + x] = 0.9; // línea
  for (let y = 30; y < 32; y++) for (let x = 70; x < 72; x++) p[y * W + x] = 0.9; // mota
  for (let y = 30; y < 40; y++) for (let x = 10; x < 40; x++) p[y * W + x] = 0.4; // floja
  const b = dbBoxes(p, W, H);
  assert.equal(b.length, 1);
  assert.ok(b[0].x0 < 10 && b[0].x1 > 60 && b[0].y0 < 10 && b[0].y1 > 20, 'agrandada');
});

test('líneas en una página normal y en una tira alta (por trozos, sin repetir las del solape)', async () => {
  const lines = await detectTextLines(page(800, 1200), fake([{ x: 0.1, y: 0.1, w: 0.5, h: 0.03 }]));
  assert.equal(lines.length, 1);
  assert.ok(Math.abs(lines[0].y - 0.1) < 0.03, String(lines[0].y));
  // Tira de 800 × 4000: trozos de 1200 px cada 960; una línea en 0,26 (≈ 1040 px) cae en dos trozos.
  const H = 4000, tiles = [0, 960, 1920, 2880].map((y0) => ({ y0: y0 / H, h: Math.min(1200, H - y0) / H }));
  const strip = await detectTextLines(page(800, H), fake([{ x: 0.1, y: 0.26, w: 0.5, h: 0.01 }, { x: 0.2, y: 0.9, w: 0.3, h: 0.01 }], tiles));
  assert.equal(strip.length, 2, JSON.stringify(strip));
});

test('regiones: líneas una debajo de otra se agrupan; las lejanas, no', () => {
  const l = (y: number, x = 0.3, w = 0.3): TextBox => ({ x, y, w, h: 0.02, score: 0.9 });
  const g = groupTextLines([l(0.1), l(0.125), l(0.15), l(0.6)], 1000, 1000);
  assert.equal(g.length, 2);
  assert.equal(g.find((r) => r.lines === 3)?.lines, 3);
});

test('combinar: fuera el bocadillo sin texto, dentro el que lo tiene, nuevas las cartelas y fuera los trocitos', () => {
  const bubbles: DetectedBubble[] = [
    { kind: 'speech', shape: { type: 'ellipse', cx: 0.3, cy: 0.2, rx: 0.1, ry: 0.08 } }, // con texto
    { kind: 'speech', shape: { type: 'ellipse', cx: 0.7, cy: 0.2, rx: 0.1, ry: 0.08 } }, // una cara
  ];
  const lines: TextBox[] = [
    { x: 0.25, y: 0.19, w: 0.1, h: 0.02, score: 0.95 }, // en el bocadillo
    { x: 0.1, y: 0.8, w: 0.3, h: 0.03, score: 0.97 }, // cartela fuera de los bocadillos
    { x: 0.5, y: 0.5, w: 0.01, h: 0.01, score: 0.99 }, // trocito (10 px)
    { x: 0.6, y: 0.6, w: 0.2, h: 0.03, score: 0.6 }, // poca puntuación
  ];
  const out = combineTextDetections(bubbles, lines, groupTextLines(lines, 1000, 1000), { width: 1000, height: 1000 });
  assert.equal(out.length, 2);
  assert.equal(out[0], bubbles[0]);
  assert.equal(out[1].kind, 'caption');
  assert.ok(Math.abs((out[1].shape as { y: number }).y - 0.8) < 1e-3);
});

test('las regiones nuevas dudosas se comprueban (y se quitan si no se leen); las claras, no', async () => {
  const asked: number[] = [];
  const run = fake([{ x: 0.1, y: 0.1, w: 0.5, h: 0.03 }, { x: 0.1, y: 0.6, w: 0.02, h: 0.03 }]);
  const out = await detectTextRegions(page(1000, 1000), run, { bubbles: [], verify: async (s) => { asked.push((s as { y: number }).y); return false; } });
  assert.equal(asked.length, 1, 'solo la estrecha (unos 40 px, ya agrandada)');
  assert.equal(out.length, 1);
  assert.ok(await benchmarkTextDet(run, 1) >= 0);
});

test('bocadillos pegados: un trazo oscuro entre dos líneas no deja juntarlas, y un bocadillo con dos bloques a los lados se parte', () => {
  // Página blanca de 1000 × 1000 con una raya vertical negra en x = 500 (el contorno entre dos bocadillos).
  const W = 1000, H = 1000, data = new Uint8Array(W * H * 4).fill(255);
  for (let y = 0; y < H; y++) for (let x = 498; x < 503; x++) data.set([0, 0, 0], (y * W + x) * 4);
  const px = { width: W, height: H, data };
  const left: TextBox = { x: 0.3, y: 0.4, w: 0.18, h: 0.03, score: 0.99 }, right: TextBox = { x: 0.51, y: 0.4, w: 0.18, h: 0.03, score: 0.99 };
  assert.equal(groupTextLines([left, right], W, H).length, 1, 'sin píxeles, se juntan (misma fila)');
  assert.equal(groupTextLines([left, right], W, H, px).length, 2, 'con la raya entre ellas, no');
  // Un bocadillo (elipse) que abarca los dos textos: se parte por la raya.
  const bubble: DetectedBubble = { kind: 'speech', shape: { type: 'ellipse', cx: 0.5, cy: 0.415, rx: 0.25, ry: 0.06 } };
  const parts = combineTextDetections([bubble], [left, right], groupTextLines([left, right], W, H, px), { width: W, height: H, px });
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.shape.type === 'polygon'));
  // Sin raya pero con un hueco vacío ancho entre dos bloques a la misma altura: también se parte.
  const blank = { width: W, height: H, data: new Uint8Array(W * H * 4).fill(255) };
  const far: TextBox = { x: 0.62, y: 0.4, w: 0.12, h: 0.03, score: 0.99 };
  assert.equal(combineTextDetections([bubble], [left, far], [], { width: W, height: H, px: blank }).length, 2);
  // Dos líneas una encima de otra con mucho hueco en el mismo bocadillo: no se parte.
  const top: TextBox = { x: 0.4, y: 0.37, w: 0.2, h: 0.02, score: 0.99 }, bottom: TextBox = { x: 0.4, y: 0.44, w: 0.2, h: 0.02, score: 0.99 };
  assert.equal(combineTextDetections([bubble], [top, bottom], [], { width: W, height: H, px: blank }).length, 1);
});
