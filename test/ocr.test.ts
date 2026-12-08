// Partes puras del OCR: líneas de una región, unión del texto, descodificación CTC y mayúsculas.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ctcDecode, joinLines, keepLine, textLines } from '../src/index.ts';
import { normalizeCase, prepareRegion } from '../src/index.ts';

/** Región de 300×200 en blanco con tres líneas de «letras» (rectangulitos negros) y un contorno. */
function region() {
  const w = 300, h = 200, data = new Uint8Array(w * h).fill(255);
  for (const [ly, n] of [[40, 8], [90, 10], [140, 6]]) {
    for (let k = 0; k < n; k++) {
      const x0 = 150 - (n * 20) / 2 + k * 20;
      for (let y = ly; y < ly + 24; y++) for (let x = x0; x < x0 + 12; x++) data[y * w + x] = 0;
    }
  }
  // Acento sobre la primera letra de la línea de abajo.
  for (let y = 132; y < 136; y++) for (let x = 93; x < 99; x++) data[y * w + x] = 0;
  // Contorno del bocadillo (toca el borde de la máscara).
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = ((x - 150) / 148) ** 2 + ((y - 100) / 98) ** 2;
    if (d <= 1) mask[y * w + x] = 1;
    if (d <= 1 && d > 0.9) data[y * w + x] = 0;
  }
  return { gray: { width: w, height: h, data }, mask };
}

test('líneas de una región: tres, de arriba abajo, con el acento en la suya y sin el contorno', () => {
  const { gray, mask } = region();
  const lines = textLines(gray, mask);
  assert.equal(lines.length, 3, JSON.stringify(lines));
  assert.ok(lines[0].y0 < lines[1].y0 && lines[1].y0 < lines[2].y0);
  assert.ok(lines[2].y0 <= 132, 'el acento va con su línea');
  assert.ok(lines.every((l) => l.x1 - l.x0 < 260), 'el contorno no cuenta');
});

test('unir líneas: guiones de final de línea, puntuación y ceros', () => {
  assert.equal(joinLines(['ESTO VA A CAM-', 'BIAR UN MONTÓN.', '¿ EN UN', 'PARQUE ?']), 'ESTO VA A CAMBIAR UN MONTÓN. ¿EN UN PARQUE?');
  assert.equal(joinLines(['DE 5O PUNTOS']), 'DE 50 PUNTOS');
  assert.ok(!keepLine({ text: 'n', confidence: 0.4 }) && keepLine({ text: 'YA', confidence: 0.95 }));
});

test('CTC: sin repetidos ni vacíos, y confianza media', () => {
  // Pasos: H H _ O L L _ A  (0 = vacío) con diccionario [H, O, L, A]
  const steps = [1, 1, 0, 2, 3, 3, 0, 4], classes = 5;
  const probs = new Float32Array(steps.length * classes);
  steps.forEach((c, t) => { probs[t * classes + c] = 0.9; });
  const r = ctcDecode(probs, steps.length, classes, ['H', 'O', 'L', 'A']);
  assert.equal(r.text, 'HOLA');
  assert.ok(Math.abs(r.confidence - 0.9) < 1e-6);
});

test('mayúsculas del rotulado y recorte con lo de fuera en blanco', () => {
  assert.equal(normalizeCase('El INCREÍBLE TRABAJO de PROTEGER', 'es'), 'EL INCREÍBLE TRABAJO DE PROTEGER');
  assert.equal(normalizeCase('Hola, ¿qué tal?', 'es'), 'Hola, ¿qué tal?');
  const crop = { width: 10, height: 10, data: new Uint8Array(400).fill(0) };
  const r = prepareRegion(crop, { x: 0, y: 0 }, { type: 'ellipse', cx: 0.5, cy: 0.5, rx: 0.3, ry: 0.3 }, 10, 10);
  assert.equal(r.mask[0], 0);
  assert.equal(r.gray.data[0], 255);
  assert.equal(r.mask[55], 1);
});

import { letterHeight, lineParts, type LineBox } from '../src/index.ts';
import { fixInvertedMarks } from '../src/index.ts';

/** Una línea a partir de sus manchas (x0, y0, ancho, alto); letras de 40 px de alto con su línea en y=100. */
const line = (...blobs: [number, number, number, number][]): LineBox => {
  const bs = blobs.map(([x, y, w, h]) => ({ x0: x, y0: y, x1: x + w - 1, y1: y + h - 1 }));
  return { x0: Math.min(...bs.map((b) => b.x0)), y0: Math.min(...bs.map((b) => b.y0)), x1: Math.max(...bs.map((b) => b.x1)), y1: Math.max(...bs.map((b) => b.y1)), blobs: bs };
};
const letters = (x: number, n: number): [number, number, number, number][] => Array.from({ length: n }, (_, k) => [x + k * 30, 100, 24, 40]);

test('signos invertidos por su forma: «¡» en cursiva con el punto desplazado, y no «Í» ni «Ñ»', () => {
  // ¡ (cuña de y=113 a 140, punto arriba a la derecha) + VAMOS
  const l1 = line([0, 113, 14, 27], [12, 100, 8, 9], ...letters(40, 5));
  const p1 = lineParts(l1, letterHeight([l1]), true);
  assert.equal(p1.segments[0].kind, 'mark');
  assert.equal(p1.segments[1].kind, 'text');
  // Í y Ñ: el acento y la virgulilla quedan por encima de las mayúsculas, y la letra es entera.
  const l2 = line(...letters(0, 2), [64, 88, 8, 9], [60, 100, 12, 40], [100, 88, 20, 7], [100, 100, 24, 40]);
  assert.ok(lineParts(l2, letterHeight([l2]), true).segments.every((s) => s.kind === 'text'));
  // «Í» achatada dentro de una palabra (IRONÍA): pegada a la letra anterior, no es un signo.
  const l3 = line(...letters(0, 4), [123, 100, 8, 9], [122, 113, 12, 27], ...letters(140, 1));
  assert.ok(lineParts(l3, letterHeight([l3]), true).segments.every((s) => s.kind === 'text'));
  // En inglés no se buscan.
  assert.ok(lineParts(l1, letterHeight([l1]), false).segments.every((s) => s.kind === 'text'));
});

test('guion de final de línea por su forma: la palabra se une; tras «?», el guion se queda', () => {
  const l = line(...letters(0, 3), [95, 118, 16, 5]);
  const p = lineParts(l, letterHeight([l]), true);
  assert.ok(p.hyphen);
  const last = p.segments.at(-1)!;
  assert.ok(last.kind === 'text' && last.x1 < 95, 'el guion no entra en el recorte');
  // Los puntos suspensivos no son un guion.
  assert.ok(!lineParts(line(...letters(0, 3), [95, 132, 6, 6]), 40, true).hyphen);
  assert.equal(joinLines([{ text: 'ESTO VA A CAM', hyphen: true }, { text: 'BIAR.' }]), 'ESTO VA A CAMBIAR.');
  assert.equal(joinLines([{ text: '¿VERDAD?', hyphen: true }, { text: 'HABÍA' }]), '¿VERDAD?- HABÍA');
});

test('ortografía: signos de apertura que faltan o se leyeron como «i»', () => {
  assert.equal(fixInvertedMarks('iVAMOS A LA CIUDAD VIEJA!').text, '¡VAMOS A LA CIUDAD VIEJA!');
  assert.equal(fixInvertedMarks('¿EN UN PARQUE? NO ME JODAS!').text, '¿EN UN PARQUE? ¡NO ME JODAS!');
  assert.equal(fixInvertedMarks('ESO DICEN.. A QUE SÍ?').text, 'ESO DICEN.. ¿A QUE SÍ?');
  assert.equal(fixInvertedMarks('¡OYE... ESPERA!').text, '¡OYE... ESPERA!');
  assert.equal(fixInvertedMarks('¿DE VERDAD?!').text, '¿DE VERDAD?!');
  assert.equal(fixInvertedMarks('YA, TIENES RAZÓN.').changed, false);
});

test('español: letras, acentos, diéresis, signos permitidos y paréntesis', async () => {
  const { cleanSpanish, oneAccent } = await import('../src/index.ts');
  const c = (t: string) => cleanSpanish(t).text;
  assert.equal(c('PINGÜINO Y CIGÜEÑA'), 'PINGUINO Y CIGUEÑA', 'diéresis fuera, Ñ se queda');
  assert.equal(c('ÀQUÍ ÊSTÁ'), 'AQUÍ ESTÁ', 'cualquier acento en vocal es agudo, y uno por palabra');
  assert.equal(oneAccent('ÁQUÍ'), 'AQUÍ');
  assert.equal(c('ŠEÑOR ĆAMARA FRANÇA'), 'SEÑOR CAMARA FRANÇA', 'consonantes sin marcas, salvo Ñ y Ç');
  assert.equal(c('¡HOLA! (EN VOZ BAJA) ¿QUÉ TAL?'), '¡HOLA! EN VOZ BAJA ¿QUÉ TAL?', 'paréntesis fuera');
  assert.equal(c('ESPERA… “ADIÓS”: 15 AÑOS; ¡S-SÍ! #@*'), 'ESPERA... "ADIÓS": 15 AÑOS; ¡S-SÍ!', 'signos permitidos, cifras y guion interior');
  assert.equal(c('ESTO VA A CAM- BIAR'), 'ESTO VA A CAMBIAR', 'palabra partida entre líneas');
  assert.equal(c('—HOLA—'), '—HOLA—');
});

test('ortografía: «I» o «L» sueltas delante de una exclamación son el signo de apertura', async () => {
  const { fixInvertedMarks } = await import('../src/index.ts');
  assert.equal(fixInvertedMarks('I VAMOS!').text, '¡VAMOS!');
  assert.equal(fixInvertedMarks('L QUÉ PASA?').text, '¿QUÉ PASA?');
  assert.equal(fixInvertedMarks('1NO!').text, '¡NO!');
  assert.equal(fixInvertedMarks('ILUSO!').text, '¡ILUSO!', 'pegada: se añade el signo, pero la I se queda');
});

test('diccionario: acentos, letra sobrante, letra confundida, signo de apertura y nombres repetidos', async () => {
  const { correctSpanish, repeatedWords } = await import('../src/index.ts');
  const words = ['lo', 'siento', 'que', 'no', 'es', 'eso', 'mogollón', 'último', 'una', 'explosión', 'vamos', 'pero', 'kaneda'];
  const lex = { has: (w: string) => words.includes(w), rank: (w: string) => { const i = words.indexOf(w); return i < 0 ? Infinity : i; } };
  const c = (t: string, known?: Set<string>) => correctSpanish(t, lex, known);
  assert.equal(c('ESTÁ SANGRANDO MOGOLLON').text, 'ESTÁ SANGRANDO MOGOLLÓN', 'acento');
  assert.equal(c('¿ZUNA EXPLOSIÓN?').text, '¿UNA EXPLOSIÓN?', 'letra sobrante al principio');
  assert.equal(c('PERO OLTIMO').text, 'PERO ÚLTIMO', 'letra confundida');
  assert.equal(c('ILO SIENTO!').text, '¡LO SIENTO!', 'signo de apertura leído como I');
  assert.equal(c('VAMOS, FLIPO').text, 'VAMOS, FLIPO', 'una vocal final no es una letra sobrante');
  const r = c('VAMOS, FLIPO');
  assert.deepEqual(r.unknown, ['FLIPO'], 'lo que no sabe corregir, se marca');
  assert.deepEqual(c('TETSUO, VAMOS', repeatedWords(['TETSUO', 'TETSUO!'])).unknown, [], 'los nombres que se repiten valen');
});

test('bocadillo con trama alrededor dentro de la forma: solo cuenta el interior', async () => {
  const { bubbleInterior } = await import('../src/index.ts');
  const w = 300, h = 240, gray = new Uint8Array(w * h);
  // Trama de puntos en todo el recorte.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) gray[y * w + x] = x % 4 < 2 && y % 4 < 2 ? 0 : 235;
  // Bocadillo blanco con contorno negro y dos líneas de «letras».
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = ((x - 150) / 110) ** 2 + ((y - 120) / 90) ** 2;
    if (d <= 1) gray[y * w + x] = d > 0.92 ? 0 : 255;
  }
  for (const ly of [95, 135]) for (let k = 0; k < 6; k++) for (let y = ly; y < ly + 20; y++) for (let x = 90 + k * 22; x < 102 + k * 22; x++) gray[y * w + x] = 0;
  const mask = new Uint8Array(w * h).fill(1);
  const inner = bubbleInterior(gray, mask, w, h)!;
  assert.ok(inner, 'hay bocadillo');
  assert.equal(inner[10 * w + 10], 0, 'la trama de fuera, no');
  assert.equal(inner[100 * w + 95], 1, 'las letras, sí');
  assert.equal(inner[120 * w + 150], 1, 'el blanco del bocadillo, sí');
  const lines = textLines({ width: w, height: h, data: gray.map((v, i) => (inner[i] ? v : 255)) }, inner);
  assert.equal(lines.length, 2, JSON.stringify(lines.map((l) => [l.y0, l.y1])));
});

test('una línea partida por un hueco ancho se lee de izquierda a derecha aunque el trozo derecho empiece más arriba', () => {
  // «MIERDA... MIRAD...»: dos grupos de letras a la misma altura, el derecho 1 px más arriba, con un
  // hueco de varias letras entre ellos (lo que deja la línea en dos trozos).
  const w = 400, h = 160, data = new Uint8Array(w * h).fill(255);
  const letters = (x0: number, n: number, y0: number) => { for (let k = 0; k < n; k++) for (let y = y0; y < y0 + 24; y++) for (let x = x0 + k * 20; x < x0 + k * 20 + 12; x++) data[y * w + x] = 0; };
  letters(30, 6, 21); letters(60, 4, 70); // primera línea y línea de abajo (para la mediana)
  letters(30, 5, 120); letters(250, 5, 119); // la línea partida
  const lines = textLines({ width: w, height: h, data });
  const row = lines.filter((l) => l.y0 > 100);
  assert.equal(row.length, 2, JSON.stringify(lines));
  assert.ok(row[0].x0 < row[1].x0, 'primero el trozo de la izquierda');
  assert.ok(lines.indexOf(row[0]) > lines.findIndex((l) => l.y0 < 100 && l.y0 > 50), 'después de la línea de encima');
});

test('texto claro sobre fondo oscuro: se invierte y salen sus líneas', async () => {
  const { lightOnDark } = await import('../src/ocr/region.ts');
  // Cartela negra de 200×60 con una línea de letras blancas.
  const w = 200, h = 60, rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) rgba[i * 4 + 3] = 255;
  for (let k = 0; k < 8; k++) for (let y = 18; y < 42; y++) for (let x = 20 + k * 20; x < 32 + k * 20; x++) rgba.set([255, 255, 255], (y * w + x) * 4);
  const r = prepareRegion({ width: w, height: h, data: rgba }, { x: 0, y: 0 }, { type: 'rect', x: 0, y: 0, w: 1, h: 1 }, w, h);
  assert.equal(r.gray.data[0], 255, 'el fondo pasa a ser papel');
  assert.equal(r.gray.data[20 * w + 25], 0, 'las letras, tinta');
  assert.equal(r.rgba.data[(20 * w + 25) * 4], 0, 'también en la imagen que lee el modelo');
  assert.equal(textLines(r.gray, r.mask).length, 1);
  // Un bocadillo normal (tinta sobre papel) no se toca.
  assert.equal(lightOnDark(new Uint8Array(400).map((_, i) => (i % 10 < 2 ? 0 : 255)), new Uint8Array(400).fill(1)), false);
});

test('letras en diagonal: se ve hacia dónde van (para enderezarlas); en horizontal, no se toca', async () => {
  const { textAngle } = await import('../src/ocr/region.ts');
  const blob = (x: number, y: number) => ({ x0: x, y0: y, x1: x + 10, y1: y + 14 });
  const line = (blobs: ReturnType<typeof blob>[]) => ({ x0: 0, y0: 0, x1: 0, y1: 0, blobs });
  // Cinco letras en diagonal, cada una en su «línea» (como las corta la búsqueda de líneas).
  const diag = [0, 1, 2, 3, 4].map((k) => line([blob(20 + k * 22, 20 + k * 22)]));
  const a = textAngle(diag)!;
  assert.ok(Math.abs(a - Math.PI / 4) < 0.05, String(a));
  assert.equal(textAngle([line([0, 1, 2, 3, 4].map((k) => blob(20 + k * 22, 30)))]), undefined);
  assert.equal(textAngle([line([blob(0, 0), blob(5, 40)])]), undefined, 'pocas letras');
});
