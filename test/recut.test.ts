// Volver a cortar la tira vertical: huecos, ajuste de cortes, cortes desde cero y el plan (trozos,
// viñetas y textos reubicados, índice e ids).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { autoCuts, composeTramo, cutCrosses, defaultMaxHeight, extent, fitCuts, planRecut, snapCut, stripCuts, stripGaps, stripSpans, type Manifest, type Page } from '../src/index.ts';

/** Tira de 100 px de ancho: tres tramos de 1000 px y viñetas a 0–300, 400–1200 (cruza), 1300–1500, 2100–2900. */
function strip(): Manifest {
  const page = (i: number): Page => ({ id: `p${i + 1}`, image: `img/${i + 1}.png`, width: 100, height: 1000 });
  const pages = [page(0), page(1), page(2)];
  pages[0].panels = [
    { id: 'a', shape: { type: 'rect', x: 0, y: 0, w: 1, h: 0.3 } },
    { id: 'b', shape: { type: 'rect', x: 0, y: 0.4, w: 1, h: 0.8 } },
  ];
  pages[0].texts = [{ id: 'ta', kind: 'speech', panel: 'a', shape: { type: 'ellipse', cx: 0.5, cy: 0.1, rx: 0.2, ry: 0.05 } }];
  pages[1].panels = [{ id: 'c', shape: { type: 'rect', x: 0, y: 0.3, w: 1, h: 0.2 } }];
  pages[1].texts = [{ id: 'tb', kind: 'speech', panel: 'c', shape: { type: 'polygon', points: [[0.1, 0.32], [0.5, 0.32], [0.3, 0.4]] } }];
  pages[2].panels = [{ id: 'd', shape: { type: 'rect', x: 0, y: 0.1, w: 1, h: 0.8 } }];
  return {
    koma: '0.1', metadata: { layout: 'scrolled' }, pages,
    contents: [{ id: 'e1', type: 'episode', start: 'p1', end: 'p2' }, { id: 'e2', type: 'episode', start: 'p3', end: 'p3' }],
  };
}

test('cortes actuales y huecos', () => {
  const m = strip();
  assert.deepEqual(stripCuts(m), [{ y: 1000 }, { y: 2000, locked: true }]);
  const gaps = stripGaps(m, 0);
  assert.deepEqual(gaps.map((g) => [Math.round(g.top), Math.round(g.bottom)]), [[300, 400], [1200, 1300], [1500, 2100], [2900, 3000]]);
  // El corte de 1000 parte la viñeta b: el hueco más cercano es 1200–1300.
  assert.equal(snapCut(1000, gaps), 1250);
  assert.equal(snapCut(1700, gaps), 1700);
  assert.equal(snapCut(1000, gaps, 50), 1000);
});

test('un corte por el borde de una viñeta, o entre dos que se tocan, no parte nada', () => {
  const m = strip();
  const spans = stripSpans(m);
  assert.equal(cutCrosses(spans, 1000), true);
  assert.equal(cutCrosses(spans, 1200), false);
  assert.equal(cutCrosses(spans, 1200.5), false);
  assert.equal(cutCrosses(spans, 1198), true);
  // b acaba justo donde empieza una viñeta nueva: el corte ahí se queda (y no se recompone nada).
  m.pages[1].panels!.unshift({ id: 'b2', shape: { type: 'rect', x: 0, y: 0.2, w: 1, h: 0.1 } });
  assert.deepEqual(fitCuts(m, [{ y: 1200 }]).map((c) => c.y), [1200]);
});

test('ajustar los cortes a los huecos, sin mover los de capítulo', () => {
  const m = strip();
  assert.deepEqual(fitCuts(m, stripCuts(m), { margin: 0 }), [{ y: 1250 }, { y: 2000, locked: true }]);
  // Con un alto máximo, los tramos más altos se cortan por sus huecos.
  assert.deepEqual(fitCuts(m, stripCuts(m), { margin: 0, maxHeight: 600, minHeight: 100 }).map((c) => c.y), [350, 1250, 1800, 2000]);
  // Desde cero: solo el inicio de capítulo y, si se pide, tramos más bajos.
  assert.deepEqual(autoCuts(m, { margin: 0 }), [{ y: 2000, locked: true }]);
});

test('una viñeta más alta que el máximo se corta en el primer hueco después', () => {
  const m = strip();
  // De 2000 a 3000 solo hay un hueco al final (2950): con 500 como máximo se corta ahí.
  assert.deepEqual(autoCuts(m, { margin: 0, maxHeight: 500, minHeight: 10 }).map((c) => c.y).filter((y) => y >= 2000), [2000, 2950]);
  // Si se pasa del límite absoluto, se corta por donde toque.
  assert.deepEqual(autoCuts(m, { margin: 0, maxHeight: 500, minHeight: 10, hardMax: 700 }).map((c) => c.y).filter((y) => y >= 2000), [2000, 2500]);
});

test('plan: trozos, tramos que se conservan, viñetas y textos reubicados', () => {
  const m = strip();
  const plan = planRecut(m, [{ y: 1250 }, { y: 2000, locked: true }]);
  assert.equal(plan.unchanged, false);
  assert.deepEqual(plan.tramos.map((t) => [t.top, t.bottom, t.keep]), [[0, 1250, undefined], [1250, 2000, undefined], [2000, 3000, 2]]);
  assert.deepEqual(plan.tramos[0].pieces, [{ page: 0, sy: 0, sh: 1000, dy: 0, dh: 1000 }, { page: 1, sy: 0, sh: 250, dy: 1000, dh: 250 }]);
  assert.deepEqual(plan.tramos[1].pieces, [{ page: 1, sy: 250, sh: 750, dy: 0, dh: 750 }]);
  // Renumeradas en orden (ids e imágenes); el tramo que no cambia conserva su imagen (con otro nombre).
  assert.deepEqual(plan.pages.map((p) => [p.id, p.image, p.width, p.height]), [['p1', 'img/001.png', 100, 1250], ['p2', 'img/002.png', 100, 750], ['p3', 'img/003.png', 100, 1000]]);
  // b ya no cruza: cabe en el primer tramo nuevo. c pasa al segundo, con su texto.
  assert.deepEqual(plan.pages[0].panels!.map((v) => v.id), ['a', 'b']);
  assert.deepEqual(plan.pages[0].panels![1].shape, { type: 'rect', x: 0, y: 0.32, w: 1, h: 0.64 });
  assert.deepEqual(plan.pages[1].panels, [{ id: 'c', shape: { type: 'rect', x: 0, y: 0.0667, w: 1, h: 0.2667 } }]);
  assert.deepEqual(plan.pages[1].texts!.map((t) => [t.id, t.panel]), [['tb', 'c']]);
  assert.deepEqual(plan.pages[2].panels![0].shape, m.pages[2].panels![0].shape);
  assert.equal(plan.crossing, 0);
  assert.deepEqual(plan.contents!.map((c) => [c.start, c.end]), [['p1', 'p2'], ['p3', 'p3']]);
});

test('plan: un corte que parte una viñeta la deja desbordando, y el texto que empieza después pierde la viñeta', () => {
  const m = strip();
  // Corte a 500 (dentro de b) y a 1310 (dentro de c, después de que empiece su texto, a 1320, no).
  const plan = planRecut(m, [{ y: 500 }, { y: 1310 }]);
  assert.deepEqual(plan.tramos.map((t) => [t.top, t.bottom]), [[0, 500], [500, 1310], [1310, 2000], [2000, 3000]]);
  const b = plan.pages[0].panels!.find((v) => v.id === 'b')!;
  assert.deepEqual(Object.values(extent(b.shape)).map((v) => Math.round(v * 1e4) / 1e4), [0, 0.8, 1, 2.4]);
  assert.equal(plan.crossing, 2);
  // c empieza a 1300 (tramo 2) y su texto a 1320 (tramo 3): ya no pueden apuntarse (S2).
  assert.deepEqual(plan.unlinked, ['tb']);
  assert.equal(plan.pages[2].texts![0].panel, undefined);
});

test('plan: los cortes de siempre no cambian nada; ids que no siguen un patrón se conservan', () => {
  const m = strip();
  assert.equal(planRecut(m, stripCuts(m)).unchanged, true);
  assert.deepEqual(planRecut(m, stripCuts(m)).pages.map((p) => p.image), ['img/1.png', 'img/2.png', 'img/3.png']);
  m.pages[0].id = 'portada';
  m.contents![0].start = 'portada';
  const plan = planRecut(m, [{ y: 1250 }]);
  assert.deepEqual(plan.pages.map((p) => p.id), ['p1', 'p4', 'p3']);
  assert.deepEqual(plan.contents!.map((c) => [c.start, c.end]), [['p1', 'p4'], ['p3', 'p3']]);
  // El inicio de capítulo siempre es un corte, aunque no venga en la lista.
  assert.deepEqual(planRecut(m, []).tramos.map((t) => t.top), [0, 2000]);
});

test('composición de un tramo nuevo: filas copiadas tal cual y, con otro ancho, escaladas', async () => {
  // Dos tramos de 4 px de ancho y 10 de alto; cada fila, gris con el valor de su índice en la tira.
  const px = (w: number, h: number, base: number) => {
    const data = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set([base + y, base + y, base + y, 255], (y * w + x) * 4);
    return { width: w, height: h, data };
  };
  const m: Manifest = { koma: '0.1', metadata: { layout: 'scrolled' }, pages: [
    { id: 'p1', image: '1.png', width: 4, height: 10 }, { id: 'p2', image: '2.png', width: 4, height: 10 },
  ] };
  const src = [px(4, 10, 0), px(4, 10, 10)];
  const plan = planRecut(m, [{ y: 5 }, { y: 15 }]);
  assert.equal(plan.tramos.length, 3);
  const mid = await composeTramo(plan, 1, (k) => src[k]);
  assert.equal(mid.height, 10);
  assert.deepEqual([...Array(10).keys()].map((y) => mid.data[y * 16]), [5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  // El segundo tramo, de 2 px de ancho y 5 de alto, se escala al ancho de la tira (4 × 10).
  const m2: Manifest = { ...m, pages: [m.pages[0], { id: 'p2', image: '2.png', width: 2, height: 5 }] };
  const src2 = [px(4, 10, 0), px(2, 5, 100)];
  const plan2 = planRecut(m2, [{ y: 5 }]);
  const last = await composeTramo(plan2, 1, (k) => src2[k]);
  assert.equal(last.width, 4);
  assert.equal(last.height, 15);
  assert.deepEqual([...Array(5).keys()].map((y) => last.data[y * 16]), [5, 6, 7, 8, 9]);
  // Ampliado en vertical al doble: las filas van de 100 a 104, en orden y sin huecos blancos.
  const rows = [...Array(10).keys()].map((y) => last.data[(5 + y) * 16]);
  assert.ok(rows.every((v, i) => v >= 100 && v <= 104 && (i === 0 || v >= rows[i - 1])), rows.join(','));
  assert.equal(defaultMaxHeight({ ...m, pages: [{ ...m.pages[0], width: 1200 }] }), 4800);
  assert.equal(defaultMaxHeight({ ...m, pages: [{ ...m.pages[0], width: 2500 }] }), 8000);
});
