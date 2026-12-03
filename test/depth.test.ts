// Extensión depth (spec §10.1) y koma.pack (§2.5): profundidad por viñeta, máscara de movimiento,
// y escritura y lectura del pack.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openCbzBytes, validatePackage } from 'koma-validate';
import {
  buildPack, decodePng, depthInputSize, depthMapSize, encodeDepthPng, estimateDepth, motionMask, openKoma, ZipReader, bytesSource, writeCbzBytes,
  type DepthTensor, type Manifest, type Pixels, type Shape,
} from '../src/index.ts';

const blank = (w: number, h: number): Pixels => ({ width: w, height: h, data: new Uint8Array(w * h * 4).fill(255) });
const rect = (x: number, y: number, w: number, h: number): Shape => ({ type: 'rect', x, y, w, h });

test('entrada del modelo: múltiplo de 14, lado largo 518 y parches acotados', () => {
  const a = depthInputSize(1000, 1500);
  assert.equal(a.height, 518);
  assert.equal(a.width % 14, 0);
  const strip = depthInputSize(300, 1200);
  assert.ok(strip.width >= 252, `ancho ${strip.width}`);
  assert.ok((strip.width / 14) * (strip.height / 14) <= 37 * 37);
});

test('tamaño del mapa: 768 en el lado largo, 540 de ancho en tiras, nunca mayor que la imagen', () => {
  assert.deepEqual(depthMapSize(2000, 3000, false), { width: 512, height: 768 });
  assert.deepEqual(depthMapSize(720, 6000, true), { width: 540, height: 4500 });
  assert.deepEqual(depthMapSize(400, 600, false), { width: 400, height: 600 });
});

test('profundidad por viñeta: cada una usa todo el rango, fuera de las viñetas 0, sin contar los textos', async () => {
  const image = blank(1000, 1500);
  const panels = [rect(0.05, 0.05, 0.9, 0.4), rect(0.05, 0.5, 0.9, 0.45)];
  const texts = [rect(0.1, 0.1, 0.2, 0.1)];
  // Modelo falso: degradado vertical en cada recorte (más cerca abajo).
  const infer = async (t: DepthTensor) => {
    const out = new Float32Array(t.width * t.height);
    for (let y = 0; y < t.height; y++) out.fill(y / t.height, y * t.width, (y + 1) * t.width);
    return out;
  };
  let calls = 0;
  const map = await estimateDepth({ image, panels, texts }, (t) => { calls++; return infer(t); });
  assert.equal(calls, 2);
  assert.deepEqual([map.width, map.height], [512, 768]);
  const at = (x: number, y: number) => map.data[Math.floor(y * map.height) * map.width + Math.floor(x * map.width)];
  assert.equal(at(0.01, 0.01), 0, 'fuera de las viñetas');
  assert.equal(at(0.5, 0.47), 0, 'calle entre viñetas');
  for (const [y0, y1] of [[0.07, 0.43], [0.52, 0.93]]) {
    assert.ok(at(0.5, y0) < 20, `arriba de la viñeta ${at(0.5, y0)}`);
    assert.ok(at(0.5, y1) > 235, `abajo de la viñeta ${at(0.5, y1)}`);
  }
  // 128 niveles como mucho.
  assert.ok(new Set(map.data).size <= 128);
  const png = encodeDepthPng(map);
  assert.equal(png[25], 0, 'PNG en escala de grises');
  const back = decodePng(png);
  assert.equal(back?.data[(Math.floor(0.9 * 768) * 512 + 256) * 4], at(0.5, 0.9));
});

test('sin viñetas, la página entera es una región', async () => {
  const map = await estimateDepth({ image: blank(300, 200), panels: [], texts: [] }, async (t) => {
    const out = new Float32Array(t.width * t.height);
    for (let i = 0; i < out.length; i++) out[i] = (i % t.width) / t.width;
    return out;
  });
  assert.ok(map.data[0] < 10 && map.data[map.width - 1] > 245);
});

test('máscara de movimiento: quietos los bordes, las calles y los textos; dueño de cada píxel', () => {
  const panels = [rect(0, 0, 0.5, 1), rect(0.5, 0, 0.5, 1)];
  const texts = [rect(0.1, 0.4, 0.2, 0.2)];
  const W = 200, H = 200;
  const { weight, owner } = motionMask(panels, texts, W, H);
  const at = (a: Uint8Array, x: number, y: number) => a[Math.floor(y * H) * W + Math.floor(x * W)];
  assert.equal(at(weight, 0.75, 0.5), 255, 'interior');
  assert.equal(at(weight, 0.5, 0.5), 0, 'borde entre viñetas');
  assert.equal(at(weight, 0.2, 0.5), 0, 'texto');
  const near = at(weight, 0.2, 0.37);
  assert.ok(near > 0 && near < 255, `junto al texto, transición: ${near}`);
  assert.equal(at(owner, 0.25, 0.5), 1);
  assert.equal(at(owner, 0.75, 0.5), 2);
});

const manifest = (over: Partial<Manifest> = {}): Manifest => ({
  koma: '0.1',
  metadata: { series: { title: { es: 'Prueba' } }, unit: { type: 'oneshot' }, readingDirection: 'ltr' },
  pages: [
    { id: 'p1', image: '001.png', width: 2, height: 3, depth: 'depth/001.png' },
    { id: 'p2', image: '002.png', width: 2, height: 3 },
  ],
  ...over,
} as Manifest);
const page = encodeDepthPng({ width: 2, height: 3, data: new Uint8Array(6).fill(200) });
const files = [
  { name: '001.png', read: async () => page },
  { name: '002.png', read: async () => page },
];
const depthPng = encodeDepthPng({ width: 2, height: 3, data: Uint8Array.from([0, 50, 100, 150, 200, 250]) });

test('koma.pack: se escribe sin comprimir, valida y se lee el mapa', async () => {
  const bytes = await writeCbzBytes(manifest({ extensions: ['depth'] }), files, [], { pack: [{ name: 'depth/001.png', data: depthPng }] });
  const zip = await ZipReader.open(bytesSource(bytes));
  assert.equal(zip.entry('koma.pack')?.method, 0);
  const r = validatePackage(openCbzBytes(bytes, 'd.cbz'));
  assert.deepEqual(r.issues, []);
  const book = await openKoma(bytes);
  assert.deepEqual(await book.depthMap(0), depthPng);
  assert.equal(await book.depthMap(1), undefined);
  assert.deepEqual(await book.packFiles(), ['depth/001.png']);
});

test('koma.pack: se conserva al reescribir sin pack, y se quita con un pack vacío', async () => {
  const first = await writeCbzBytes(manifest({ extensions: ['depth'] }), files, [], { pack: [{ name: 'depth/001.png', data: depthPng }] });
  const book = await openKoma(first);
  const again = await writeCbzBytes(book.manifest!, book.files().filter((n) => n !== 'koma.json' && n !== 'ComicInfo.xml').map((name) => ({ name, read: () => book.read(name) })));
  assert.equal((await ZipReader.open(bytesSource(again))).entry('koma.pack')?.method, 0);
  assert.deepEqual(await (await openKoma(again)).depthMap(0), depthPng);
  const none = await writeCbzBytes(manifest(), files, [], { pack: [] });
  assert.equal((await ZipReader.open(bytesSource(none))).has('koma.pack'), false);
});

test('koma.pack externo: tiene prioridad sobre el interno; un pack comprimido se ignora con aviso', async () => {
  const inner = await writeCbzBytes(manifest({ extensions: ['depth'] }), files, [], { pack: [{ name: 'depth/001.png', data: page }] });
  const external = await buildPack([{ name: 'depth/001.png', data: depthPng }]);
  const book = await openKoma(inner, { sidecarPack: external });
  assert.deepEqual(await book.depthMap(0), depthPng);

  const { zipSync } = await import('fflate');
  const compressed = zipSync({ 'koma.json': new TextEncoder().encode(JSON.stringify(manifest({ extensions: ['depth'] }))), '001.png': page, '002.png': page, 'koma.pack': [external, { level: 6 }] });
  const b2 = await openKoma(compressed);
  assert.equal(await b2.depthMap(0), undefined);
  assert.ok(b2.warnings.some((w) => w.includes('comprimido')));
});

test('huella de viñetas y textos, nombre del mapa y comprobación de la salida del modelo', async () => {
  const { checkDepthOutput, depthKey, depthResourceName, DEPTH_MODELS, depthModel } = await import('../src/index.ts');
  const page = { panels: [{ shape: { type: 'rect' as const, x: 0, y: 0, w: 1, h: 0.5 } }], texts: [] };
  assert.equal(depthKey(page), depthKey(structuredClone(page)));
  assert.notEqual(depthKey(page), depthKey({ panels: [{ shape: { type: 'rect', x: 0, y: 0, w: 1, h: 0.6 } }] }));
  const a = depthResourceName('p 1/á', new Uint8Array([1, 2, 3])), b = depthResourceName('p 1/á', new Uint8Array([1, 2, 4]));
  assert.match(a, /^depth\/p-1-á-[0-9a-f]{8}\.png$/);
  assert.notEqual(a, b);
  assert.throws(() => checkDepthOutput(new Float32Array(100).fill(3)), /plano/);
  assert.throws(() => checkDepthOutput(Float32Array.from({ length: 100 }, (_, i) => (i === 7 ? NaN : i))), /no finitos/);
  checkDepthOutput(Float32Array.from({ length: 100 }, (_, i) => i));
  assert.deepEqual(DEPTH_MODELS.map((m) => m.precision), ['int8', 'fp16', 'fp32']);
  assert.equal(depthModel().precision, 'int8');
});

test('dónde se calcula: GPU fp16, fp32 o CPU, GPU que falló, páginas a la vez y detección por WebGPU', async () => {
  const { chooseDepthBackend, depthBackends, depthPrecisionFor, depthWorkers, detectWebDepthDevice } = await import('../src/index.ts');
  const mac = { gpu: { name: 'apple m', f16: true }, cores: 8, memory: 8 };
  assert.deepEqual(depthBackends(mac), ['gpu-f16', 'gpu-f32', 'cpu']);
  assert.equal(chooseDepthBackend(mac), 'gpu-f16');
  assert.equal(chooseDepthBackend({ ...mac, gpu: { name: 'x', f16: false } }), 'gpu-f32');
  assert.equal(chooseDepthBackend(mac, 'cpu'), 'cpu');
  assert.equal(chooseDepthBackend(mac, 'auto', { 'apple m': 'lenta' }), 'cpu');
  assert.equal(chooseDepthBackend({ cores: 4 }, 'gpu-f16'), 'cpu');
  assert.deepEqual(['gpu-f16', 'gpu-f32', 'cpu'].map((b) => depthPrecisionFor(b as 'cpu')), ['fp16', 'fp32', 'int8']);
  assert.equal(depthWorkers({ cores: 8 }), 4);
  assert.equal(depthWorkers({ cores: 8, memory: 4 }), 2);
  assert.equal(depthWorkers({ cores: 2 }), 1);
  assert.equal(depthWorkers({ cores: 8 }, 6), 6);
  const adapter = (o: object) => ({ gpu: { requestAdapter: async () => o }, hardwareConcurrency: 10 });
  assert.deepEqual((await detectWebDepthDevice(adapter({ features: new Set(['shader-f16']), info: { vendor: 'apple', architecture: 'metal-3' } }))).gpu, { name: 'apple metal-3', f16: true });
  assert.match((await detectWebDepthDevice(adapter({ features: new Set(), info: { isFallbackAdapter: true } }))).gpuWhy!, /emulada/);
  assert.match((await detectWebDepthDevice({ hardwareConcurrency: 4 })).gpuWhy!, /WebGPU/);
});
