// Espacio de trabajo en Node (koma ocr, MCP), dibujo de lo marcado y servidor MCP, con el ejemplo de
// Pepper&Carrot (CC BY 4.0) de la especificación. El OCR de verdad necesita descargar el modelo: aquí
// se prueba con un motor falso; `KOMA_TEST_OCR=1` lo prueba con el modelo real.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openCbz, validatePackage } from 'koma-validate';
import { renderOverlay } from '../src/overlay.ts';
import { addTranslation, detectTextsIn, ocrTexts, openWorkspace, pagePixels, recutStrip, saveWorkspace, transcription } from '../src/workspace.ts';
import { fitCuts, stripCuts } from '../src/recut.ts';
import type { OcrEngine } from '../src/ocr-node.ts';

const EXAMPLE = new URL('../vendor/koma/examples/peppercarrot-ep01/', import.meta.url).pathname;
const WEBTOON = new URL('../vendor/koma/examples/peppercarrot-ep01-webtoon/', import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), 'koma-ws-'));

test('abre un cómic Koma con sus traducciones, lo edita y lo guarda válido', async () => {
  const ws = await openWorkspace(EXAMPLE);
  try {
    assert.equal(ws.isKoma, true);
    assert.equal(ws.manifest.pages.length, 3);
    assert.deepEqual(Object.keys(ws.translations).sort(), ['en', 'es', 'fr', 'ja']);
    assert.ok(!ws.files.some((f) => f.name === 'koma.json' || f.name.startsWith('koma/')));
    const de = addTranslation(ws, { lang: 'de', label: 'Prueba' });
    const first = ws.manifest.pages[0].texts![0].id;
    ws.translations[de.id].texts[first] = 'Hallo!';
    const dir = tmp();
    try {
      await saveWorkspace(ws, join(dir, 'out.cbz'));
      const r = validatePackage(openCbz(join(dir, 'out.cbz')));
      assert.deepEqual(r.issues.filter((i) => i.level === 'error'), []);
      const again = await openWorkspace(join(dir, 'out.cbz'));
      assert.equal(again.translations.de.texts[first], 'Hallo!');
      await again.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  } finally { await ws.close(); }
});

test('detectar textos no duplica los que ya están; la transcripción se crea una sola vez', async () => {
  const ws = await openWorkspace(EXAMPLE);
  try {
    const before = ws.manifest.pages.reduce((n, p) => n + (p.texts?.length ?? 0), 0);
    await detectTextsIn(ws, [0]);
    const after = ws.manifest.pages.reduce((n, p) => n + (p.texts?.length ?? 0), 0);
    assert.ok(after - before <= 2, `demasiados bocadillos nuevos: ${after - before}`);
    const a = transcription(ws, 'en');
    assert.equal(transcription(ws).id, a.id);
    assert.throws(() => addTranslation(ws, { lang: 'en', lettering: 'image' }), /S4/);
  } finally { await ws.close(); }
});

test('OCR: escribe en la transcripción lo que lee y anota la herramienta', async () => {
  const ws = await openWorkspace(EXAMPLE);
  try {
    const fake: OcrEngine = { model: { id: 'x', label: 'x', langs: ['en'], repo: '', revision: '', sha256: '', size: 0 }, lang: 'en', tool: 'falso 1.0',
      read: async () => ({ text: 'HELLO', confidence: 0.9 }), close: async () => {} };
    const ref = transcription(ws, 'en');
    const file = ws.translations[ref.id];
    const had = Object.keys(file.texts).length;
    const res = await ocrTexts(ws, fake, { pages: [0] });
    // Solo las que no tenían texto (la transcripción del ejemplo ya tiene).
    assert.equal(res.length, (ws.manifest.pages[0].texts ?? []).filter((t) => !Object.hasOwn(file.texts, t.id) || res.some((r) => r.id === t.id)).length);
    const forced = await ocrTexts(ws, fake, { pages: [0], force: true });
    assert.ok(forced.length >= res.length && forced.every((r) => file.texts[r.id] === 'HELLO'));
    assert.ok(Object.keys(file.texts).length >= had);
  } finally { await ws.close(); }
});

test('dibujo de lo marcado: reduce, recorta y pinta encima', async () => {
  const ws = await openWorkspace(EXAMPLE);
  try {
    const px = await pagePixels(ws, 0);
    const page = ws.manifest.pages[0];
    const full = renderOverlay(px, page, { maxSize: 600 });
    assert.equal(Math.max(full.width, full.height), 600);
    const zone = renderOverlay(px, page, { zone: { x: 0, y: 0, w: 0.5, h: 0.5 }, maxSize: 400, show: 'none' });
    assert.ok(Math.abs(zone.width / zone.height - (px.width / px.height)) < 0.05);
    // Hay rojo puro (viñetas) en la imagen con marcas y no en la limpia.
    const red = (img: { data: Uint8Array }) => { for (let i = 0; i < img.data.length; i += 4) if (img.data[i] === 225 && img.data[i + 1] === 40 && img.data[i + 2] === 40) return true; return false; };
    assert.equal(red(full), true);
    assert.equal(red(renderOverlay(px, page, { maxSize: 600, show: 'none' })), false);
  } finally { await ws.close(); }
});

test('volver a cortar la tira: conserva tal cual los tramos que no cambian y el resto sigue válido', async () => {
  const ws = await openWorkspace(WEBTOON);
  try {
    const m = ws.manifest;
    const ids = m.pages.flatMap((p) => [...(p.panels ?? []), ...(p.texts ?? [])].map((x) => x.id)).sort();
    const texts = structuredClone(ws.translations);
    const originals = await Promise.all(m.pages.map(async (p) => (await ws.files.find((f) => f.name === p.image)!.read()).length));
    const origQuality = (await import('../src/index.ts')).jpegInfo(await ws.files.find((f) => f.name === m.pages.at(-1)!.image)!.read())!.quality;
    // Solo se mueve el corte que parte la viñeta que desborda (entre los tramos 7 y 8).
    const r = await recutStrip(ws, fitCuts(m, stripCuts(m)));
    assert.equal(r.unchanged, false);
    assert.ok(r.made >= 1 && r.made <= 3, `tramos nuevos: ${r.made}`);
    assert.equal(r.kept, r.after - r.made);
    assert.equal(r.crossing, 0);
    assert.deepEqual(ws.manifest.pages.flatMap((p) => [...(p.panels ?? []), ...(p.texts ?? [])].map((x) => x.id)).sort(), ids);
    assert.deepEqual(ws.translations, texts);
    // Los primeros tramos no cambian: misma imagen, byte a byte (con el nombre de siempre).
    const first = await ws.files.find((f) => f.name === ws.manifest.pages[0].image)!.read();
    assert.equal(first.length, originals[0]);
    // Los tramos nuevos, en JPEG con las mismas tablas que los originales.
    const { jpegInfo } = await import('../src/index.ts');
    const fresh = ws.manifest.pages.at(-1)!;
    const info = jpegInfo(await ws.files.find((f) => f.name === fresh.image)!.read())!;
    assert.match(fresh.image, /\.jpg$/);
    assert.equal(info.quality, origQuality);
    const px = await pagePixels(ws, ws.manifest.pages.length - 1);
    assert.equal(px.height, ws.manifest.pages.at(-1)!.height);
    const dir = tmp();
    try {
      await saveWorkspace(ws, join(dir, 'out.cbz'));
      const v = validatePackage(openCbz(join(dir, 'out.cbz')));
      assert.deepEqual(v.issues.filter((i) => i.level === 'error'), []);
    } finally { rmSync(dir, { recursive: true, force: true }); }
    // Otra vez con los mismos cortes: ya no cambia nada.
    assert.equal((await recutStrip(ws, stripCuts(ws.manifest))).unchanged, true);
  } finally { await ws.close(); }
});

test('servidor MCP: herramientas, abrir, ver una página y errores claros', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'prueba', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.ts', import.meta.url).pathname, 'mcp'] }));
  try {
    const { tools } = await client.listTools();
    for (const t of ['abrir_comic', 'ver_pagina', 'detectar_vinetas', 'fijar_vinetas', 'detectar_textos', 'fijar_textos', 'leer_ocr', 'escribir_textos', 'ver_tira', 'cortar_tira', 'ver_motores', 'preparar_paginas', 'validar', 'guardar']) assert.ok(tools.some((x) => x.name === t), t);
    // Sin tuplas en los esquemas («items» con una lista): Codex descarta las herramientas que las tienen.
    for (const t of tools) assert.ok(!JSON.stringify(t.inputSchema).includes('"items":['), `${t.name}: esquema con tupla`);
    const text = (r: unknown) => ((r as { content: { type: string; text?: string }[] }).content).find((c) => c.type === "text")!.text!;
    const opened = JSON.parse(text(await client.callTool({ name: 'abrir_comic', arguments: { ruta: EXAMPLE } })));
    assert.equal(opened.paginas, 3);
    const view = await client.callTool({ name: 'ver_pagina', arguments: { comic: opened.comic, pagina: 1, tamano: 500 } });
    const content = view.content as { type: string; mimeType?: string; text?: string }[];
    assert.equal(content[0].type, 'image');
    assert.equal(content[0].mimeType, 'image/jpeg');
    assert.ok(JSON.parse(content[1].text!).vinetas.length > 0);
    const bad = await client.callTool({ name: 'ver_pagina', arguments: { comic: opened.comic, pagina: 9 } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /no existe/);
    const fixed = JSON.parse(text(await client.callTool({ name: 'fijar_vinetas', arguments: { comic: opened.comic, pagina: 1, vinetas: [{ forma: { type: 'rect', x: 0, y: 0, w: 1, h: 0.5 } }, { forma: { type: 'rect', x: 0, y: 0.5, w: 1, h: 0.5 } }] } })));
    assert.equal(fixed.vinetas.length, 2);
    const v = JSON.parse(text(await client.callTool({ name: 'validar', arguments: { comic: opened.comic } })));
    assert.equal(v.valido, true);
    // Detección clásica (sin el modelo: en la CI no se descarga) y los motores del equipo.
    const det = JSON.parse(text(await client.callTool({ name: 'detectar_textos', arguments: { comic: opened.comic, paginas: [2], metodo: 'clasico' } })));
    assert.equal(det.motor.metodo, 'clasico');
    // Preparar: estimar y hacer las viñetas que faltan (sin modelos: en la CI no se descarga nada).
    const est = JSON.parse(text(await client.callTool({ name: 'preparar_paginas', arguments: { comic: opened.comic, tareas: ['vinetas'], solo_estimar: true } })));
    assert.ok(Array.isArray(est.tareas) && est.tareas[0].tarea === 'vinetas');
    const prep = JSON.parse(text(await client.callTool({ name: 'preparar_paginas', arguments: { comic: opened.comic, tareas: ['vinetas'], max_segundos: 30 } })));
    assert.equal(prep.terminado, true);
    const motores = JSON.parse(text(await client.callTool({ name: 'ver_motores', arguments: {} })));
    assert.ok(motores.deteccion_de_texto && motores.ocr);
    // Tira vertical: ver los cortes y simular volver a cortarla.
    const strip = JSON.parse(text(await client.callTool({ name: 'abrir_comic', arguments: { ruta: WEBTOON } })));
    const seen = JSON.parse(text(await client.callTool({ name: 'ver_tira', arguments: { comic: strip.comic } })));
    assert.equal(seen.tramos.length, 8);
    assert.equal(seen.cortes_que_parten, 1);
    const sim = JSON.parse(text(await client.callTool({ name: 'cortar_tira', arguments: { comic: strip.comic, modo: 'ajustar', simular: true } })));
    assert.equal(sim.simulado, true);
    assert.equal(sim.desbordan, 0);
    assert.deepEqual(sim.parten, []);
    const flat = await client.callTool({ name: 'cortar_tira', arguments: { comic: opened.comic, modo: 'automatico' } });
    assert.equal(flat.isError, true);
  } finally { await client.close(); }
});

if (process.env.KOMA_TEST_OCR) {
  test('OCR real con PP-OCRv5 (descarga el modelo)', async () => {
    const { ocrEngine } = await import('../src/ocr-node.ts');
    const ws = await openWorkspace(EXAMPLE);
    const engine = await ocrEngine('en');
    try {
      const res = await ocrTexts(ws, engine, { pages: [0], force: true });
      assert.ok(res.filter((r) => r.text).length >= res.length / 2);
    } finally { await engine.close(); await ws.close(); }
  });
}

test('revisión con diccionario: corrige lo claro, señala lo desconocido y valen los nombres repetidos', async () => {
  const { reviewTexts } = await import('../src/index.ts');
  const { reviewTranslation } = await import('../src/workspace.ts');
  const words = new Map([['está', 1], ['sangrando', 2], ['mogollón', 3], ['que', 0], ['la', 4], ['va', 5], ['palmar', 6], ['hasta', 7], ['el', 8]]);
  const lex = { has: (w: string) => words.has(w), rank: (w: string) => words.get(w) ?? Infinity };
  const r = reviewTexts({ a: '¡QUE LA VA A PALMAR! ESTÁ SANGRANDO MOGOLLON...', b: 'HASTA EL HARUKIYA', c: 'KANEDA', d: 'KANEDA' }, lex);
  assert.equal(r.a.text, '¡QUE LA VA A PALMAR! ESTÁ SANGRANDO MOGOLLÓN...');
  assert.deepEqual(r.a.fixes, [{ from: 'MOGOLLON', to: 'MOGOLLÓN' }]);
  assert.deepEqual(r.b.unknown, ['HARUKIYA']);
  assert.deepEqual(r.c.unknown, []);
  // En un cómic abierto: se señala y, con apply, se escribe.
  const ws = await openWorkspace(EXAMPLE);
  try {
    const ref = transcription(ws, 'es');
    const id = ws.manifest.pages[0].texts![0].id;
    const tr = ws.manifest.translations!.find((x) => x.lang === 'es')!.id;
    ws.translations[tr].texts[id] = 'ESTÁ SANGRANDO MOGOLLON';
    assert.equal(reviewTranslation(ws, tr, lex)[0]?.fixed, 'ESTÁ SANGRANDO MOGOLLÓN');
    assert.equal(ws.translations[tr].texts[id], 'ESTÁ SANGRANDO MOGOLLON');
    reviewTranslation(ws, tr, lex, { apply: true });
    assert.equal(ws.translations[tr].texts[id], 'ESTÁ SANGRANDO MOGOLLÓN');
    void ref;
  } finally { await ws.close(); }
});

test('profundidad: calcula con un motor, guarda en koma.pack, se reabre al día y se desactualiza al cambiar las viñetas', async () => {
  const { computeDepth, depthState, depthOf, clearDepth } = await import('../src/workspace.ts');
  const { encodeDepthPng, estimateDepth } = await import('../src/depth.ts');
  // Motor falso: más cerca cuanto más abajo (sin modelo).
  const fake = { estimate: async (input: Parameters<typeof estimateDepth>[0]) => {
    const map = await estimateDepth(input, async (t) => Float32Array.from({ length: t.width * t.height }, (_, i) => Math.floor(i / t.width)));
    return { png: encodeDepthPng(map), width: map.width, height: map.height };
  } };
  const ws = await openWorkspace(EXAMPLE);
  const dir = tmp();
  try {
    const done = await computeDepth(ws, fake, { pages: [0, 1] });
    assert.equal(done.length, 2);
    assert.equal(depthState(ws, 0), 'ok');
    assert.equal(depthState(ws, 2), 'none');
    assert.ok(ws.manifest.extensions?.includes('depth'));
    assert.match(ws.manifest.pages[0].depth!, /^depth\/.+-[0-9a-f]{8}\.png$/);
    // Ya al día: no se recalcula.
    assert.equal((await computeDepth(ws, fake, { pages: [0] })).length, 0);
    const out = join(dir, 'out.cbz');
    await saveWorkspace(ws, out);
    assert.deepEqual(validatePackage(openCbz(out)).issues.filter((i) => i.level === 'error'), []);
    const again = await openWorkspace(out);
    try {
      assert.equal(depthState(again, 0), 'ok');
      assert.deepEqual(depthOf(again, 1), depthOf(ws, 1));
      assert.ok(!again.files.some((f) => f.name === 'koma.pack'));
      // Cambiar las viñetas deja el mapa desactualizado.
      again.manifest.pages[0].panels![0].shape = { type: 'rect', x: 0, y: 0, w: 1, h: 1 };
      assert.equal(depthState(again, 0), 'stale');
      clearDepth(again, 0); clearDepth(again, 1);
      assert.equal(again.manifest.extensions?.includes('depth') ?? false, false);
      // Guardar sobre el mismo archivo que está abierto.
      await saveWorkspace(again, out);
    } finally { await again.close(); }
    const last = await openWorkspace(out);
    try {
      assert.equal(last.manifest.pages.filter((p) => p.depth).length, 0);
      assert.deepEqual(validatePackage(openCbz(out)).issues.filter((i) => i.level === 'error'), []);
    } finally { await last.close(); }
  } finally { await ws.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('servidor MCP: profundidad (ver el mapa de un cómic que lo trae)', async () => {
  const { computeDepth } = await import('../src/workspace.ts');
  const { encodeDepthPng, estimateDepth } = await import('../src/depth.ts');
  const fake = { estimate: async (input: Parameters<typeof estimateDepth>[0]) => {
    const map = await estimateDepth(input, async (t) => Float32Array.from({ length: t.width * t.height }, (_, i) => i % t.width));
    return { png: encodeDepthPng(map), width: map.width, height: map.height };
  } };
  const dir = tmp();
  const cbz = join(dir, 'con-mapas.cbz');
  const ws = await openWorkspace(EXAMPLE);
  try { await computeDepth(ws, fake, { pages: [0] }); await saveWorkspace(ws, cbz); } finally { await ws.close(); }
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const client = new Client({ name: 'prueba', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('../src/cli.ts', import.meta.url).pathname, 'mcp'] }));
  try {
    const { tools } = await client.listTools();
    for (const t of ['calcular_profundidad', 'ver_profundidad']) assert.ok(tools.some((x) => x.name === t), t);
    const text = (r: unknown) => ((r as { content: { type: string; text?: string }[] }).content).find((c) => c.type === 'text')!.text!;
    const opened = JSON.parse(text(await client.callTool({ name: 'abrir_comic', arguments: { ruta: cbz } })));
    assert.equal(opened.profundidad.con_mapa, 1);
    const view = await client.callTool({ name: 'ver_profundidad', arguments: { comic: opened.comic, pagina: 1, tamano: 400 } });
    const content = view.content as { type: string; mimeType?: string; data?: string; text?: string }[];
    assert.equal(content[0].type, 'image');
    assert.equal(JSON.parse(content[1].text!).estado, 'al día');
    const none = await client.callTool({ name: 'ver_profundidad', arguments: { comic: opened.comic, pagina: 2 } });
    assert.equal(none.isError, true);
    const removed = JSON.parse(text(await client.callTool({ name: 'calcular_profundidad', arguments: { comic: opened.comic, quitar: true } })));
    assert.equal(removed.con_mapa, 0);
  } finally { await client.close(); rmSync(dir, { recursive: true, force: true }); }
});

if (process.env.KOMA_TEST_DEPTH) {
  test('profundidad real con Depth Anything V2 Small (descarga el modelo)', async () => {
    const { depthEngine } = await import('../src/depth-node.ts');
    const { computeDepth, depthOf } = await import('../src/workspace.ts');
    const ws = await openWorkspace(EXAMPLE);
    const engine = await depthEngine();
    try {
      const done = await computeDepth(ws, engine, { pages: [0] });
      assert.equal(done.length, 1);
      assert.ok(depthOf(ws, 0)!.length > 1000);
    } finally { await engine.close(); await ws.close(); }
  });
}
