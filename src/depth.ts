// Extensión `depth` (spec §10.1): mapas de profundidad por página para el efecto de paralaje.
//
// El modelo (p. ej. Depth Anything V2 Small) no está aquí: quien llama pasa una función `infer` que
// recibe el tensor de entrada y devuelve la profundidad relativa. Esta parte prepara la entrada,
// calcula la profundidad viñeta a viñeta con los polígonos del manifiesto, la normaliza en cada una
// sin contar los textos, y compone el mapa de la página. También calcula la máscara de movimiento que
// usa el lector para dejar quietos los bordes, las calles y los textos.
import { bbox, contains } from './geometry.ts';
import { encodePng } from './png.ts';
import type { Pixels } from './pixels.ts';
import { resizeArea } from './transform.ts';
import type { Shape } from './types.ts';

/** Entrada que espera el modelo: NCHW float32, normalización de ImageNet. */
export interface DepthTensor {
  data: Float32Array;
  width: number;
  height: number;
}

/** Ejecuta el modelo: devuelve la profundidad relativa (mayor = más cerca), `width × height` valores. */
export type DepthInfer = (input: DepthTensor) => Promise<Float32Array>;

export interface DepthOptions {
  /** Lado largo del mapa (spec §10.1: 768 recomendado). */
  size: number;
  /** En tiras verticales (`scrolled`), el ancho del mapa (unos 540 px). */
  stripWidth: number;
  /** Lado largo máximo de la entrada del modelo (Depth Anything se entrenó a 518). */
  inputSize: number;
  /**
   * Lado largo mínimo. Cada viñeta se pasa al modelo más o menos al tamaño que ocupa en el mapa: más no
   * se aprovecharía, y las viñetas pequeñas se calculan muchas veces más deprisa.
   */
  minInputSize: number;
  /** Múltiplo del tamaño de entrada (el parche de ViT). */
  multiple: number;
  /** Máximo de parches por inferencia: acota la memoria de la atención. */
  maxPatches: number;
  /**
   * Niveles de gris del mapa: menos niveles comprimen mejor. Con 64, cada escalón mueve el dibujo una
   * fracción de píxel, y el mapa pesa un 30 % menos que con 128.
   */
  levels: number;
}

export const DEFAULT_DEPTH: DepthOptions = { size: 768, stripWidth: 540, inputSize: 518, minInputSize: 392, multiple: 14, maxPatches: 37 * 37, levels: 64 };

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

/** Tamaño de la entrada del modelo para una imagen: lado largo `inputSize`, múltiplo del parche. */
export function depthInputSize(width: number, height: number, o: Partial<DepthOptions> = {}): { width: number; height: number } {
  const { inputSize, multiple, maxPatches } = { ...DEFAULT_DEPTH, ...o };
  const fit = (s: number) => ({
    width: Math.max(2 * multiple, Math.round((width * s) / multiple) * multiple),
    height: Math.max(2 * multiple, Math.round((height * s) / multiple) * multiple),
  });
  // En regiones muy alargadas, el lado corto no baja de la mitad de `inputSize`.
  let s = Math.max(inputSize / Math.max(width, height), Math.min(inputSize / 2 / Math.min(width, height), (2 * inputSize) / Math.max(width, height)));
  let size = fit(s);
  while ((size.width / multiple) * (size.height / multiple) > maxPatches) { s *= 0.97; size = fit(s); }
  return size;
}

/** Prepara una imagen RGBA como entrada del modelo. */
export function depthTensor(px: Pixels, o: Partial<DepthOptions> = {}): DepthTensor {
  const { width: w, height: h } = depthInputSize(px.width, px.height, o);
  const small = resizeArea(px, w, h);
  const n = w * h;
  const data = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    const a = small.data[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) data[c * n + i] = ((small.data[i * 4 + c] * a + 255 * (1 - a)) / 255 - MEAN[c]) / STD[c];
  }
  return { data, width: w, height: h };
}

/** Tamaño del mapa de una página según la spec §10.1. */
export function depthMapSize(width: number, height: number, scrolled: boolean, o: Partial<DepthOptions> = {}): { width: number; height: number } {
  const { size, stripWidth } = { ...DEFAULT_DEPTH, ...o };
  const k = scrolled ? Math.min(1, stripWidth / width) : Math.min(1, size / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) };
}

/** Recorta un rectángulo de una imagen RGBA. */
function crop(px: Pixels, x: number, y: number, w: number, h: number): Pixels {
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) out.set(px.data.subarray(((y + r) * px.width + x) * 4, ((y + r) * px.width + x + w) * 4), r * w * 4);
  return { width: w, height: h, data: out };
}

/** Rellena con `value` los píxeles de `shape` en una rejilla de `W × H` (coordenadas normalizadas). */
function paint(grid: Uint8Array, W: number, H: number, shape: Shape, value: number, only?: (i: number) => boolean) {
  const b = bbox(shape);
  const y0 = Math.max(0, Math.floor(b.y * H)), y1 = Math.min(H, Math.ceil((b.y + b.h) * H));
  const x0 = Math.max(0, Math.floor(b.x * W)), x1 = Math.min(W, Math.ceil((b.x + b.w) * W));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = y * W + x;
    if ((!only || only(i)) && contains(shape, (x + 0.5) / W, (y + 0.5) / H)) grid[i] = value;
  }
}

/**
 * Regiones de una página en una rejilla `W × H`: `owner` dice a qué viñeta pertenece cada píxel
 * (1, 2…; 0 fuera de las viñetas; la más pequeña gana donde se solapan) y `still` marca los textos.
 * Sin viñetas, la página entera es una región (spec §10.1). Como mucho 255 viñetas.
 */
export function depthRegions(panels: Shape[], texts: Shape[], W: number, H: number): { owner: Uint8Array; still: Uint8Array } {
  const owner = new Uint8Array(W * H);
  if (!panels.length) owner.fill(1);
  const area = (s: Shape) => { const b = bbox(s); return b.w * b.h; };
  panels.slice(0, 255).map((s, i) => ({ s, i })).sort((a, b) => area(b.s) - area(a.s))
    .forEach(({ s, i }) => paint(owner, W, H, s, i + 1));
  const still = new Uint8Array(W * H);
  for (const t of texts) paint(still, W, H, t, 1);
  return { owner, still };
}

/** Escala bilineal de un mapa de valores. */
function upsample(d: Float32Array, w: number, h: number, W: number, H: number): Float32Array {
  const o = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const fy = Math.min(h - 1, Math.max(0, ((y + 0.5) * h) / H - 0.5)), y0 = Math.floor(fy), y1 = Math.min(h - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < W; x++) {
      const fx = Math.min(w - 1, Math.max(0, ((x + 0.5) * w) / W - 0.5)), x0 = Math.floor(fx), x1 = Math.min(w - 1, x0 + 1), tx = fx - x0;
      o[y * W + x] = (d[y0 * w + x0] * (1 - tx) + d[y0 * w + x1] * tx) * (1 - ty) + (d[y1 * w + x0] * (1 - tx) + d[y1 * w + x1] * tx) * ty;
    }
  }
  return o;
}

export interface PageDepthInput {
  /** La página entera, RGBA. */
  image: Pixels;
  /** Viñetas y textos de la página, en coordenadas normalizadas (las de una tira, ya recortadas a la página). */
  panels: Shape[];
  texts: Shape[];
  /** Tramo de una tira vertical (`scrolled`): cambia el tamaño del mapa. */
  scrolled?: boolean;
}

/**
 * Calcula el mapa de profundidad de una página (spec §10.1): una inferencia por viñeta, normalizada
 * en cada una (percentiles 2–98, sin contar los textos), y compuesta en un mapa gris de
 * `depthMapSize`. Fuera de las viñetas, 0.
 */
export async function estimateDepth(
  input: PageDepthInput,
  infer: DepthInfer,
  opts: Partial<DepthOptions> & { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {},
): Promise<{ width: number; height: number; data: Uint8Array }> {
  const o = { ...DEFAULT_DEPTH, ...opts };
  const { image } = input;
  const { width: W, height: H } = depthMapSize(image.width, image.height, !!input.scrolled, o);
  const { owner, still } = depthRegions(input.panels, input.texts, W, H);
  const out = new Uint8Array(W * H);
  const regions = input.panels.length ? input.panels.slice(0, 255).map((s) => bbox(s)) : [{ x: 0, y: 0, w: 1, h: 1 }];
  for (const [k, b] of regions.entries()) {
    opts.signal?.throwIfAborted();
    opts.onProgress?.(k, regions.length);
    const id = k + 1;
    // Rectángulo de la viñeta en el mapa y en la imagen original.
    const mx0 = Math.max(0, Math.floor(b.x * W)), my0 = Math.max(0, Math.floor(b.y * H));
    const mx1 = Math.min(W, Math.ceil((b.x + b.w) * W)), my1 = Math.min(H, Math.ceil((b.y + b.h) * H));
    const ix0 = Math.max(0, Math.floor((mx0 / W) * image.width)), iy0 = Math.max(0, Math.floor((my0 / H) * image.height));
    const ix1 = Math.min(image.width, Math.ceil((mx1 / W) * image.width)), iy1 = Math.min(image.height, Math.ceil((my1 / H) * image.height));
    if (mx1 - mx0 < 4 || my1 - my0 < 4 || ix1 - ix0 < 8 || iy1 - iy0 < 8) continue;
    const long = Math.max(mx1 - mx0, my1 - my0);
    const tensor = depthTensor(crop(image, ix0, iy0, ix1 - ix0, iy1 - iy0), { ...o, inputSize: Math.max(o.minInputSize, Math.min(o.inputSize, long)) });
    const raw = await infer(tensor);
    const mw = mx1 - mx0, mh = my1 - my0;
    const d = upsample(raw, tensor.width, tensor.height, mw, mh);
    // Normalización robusta con los píxeles de la viñeta que no son texto.
    const vals: number[] = [];
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
      const i = (my0 + y) * W + mx0 + x;
      if (owner[i] === id && !still[i]) vals.push(d[y * mw + x]);
    }
    if (!vals.length) for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (owner[(my0 + y) * W + mx0 + x] === id) vals.push(d[y * mw + x]);
    if (!vals.length) continue;
    vals.sort((a, c) => a - c);
    const lo = vals[Math.floor((vals.length - 1) * 0.02)], hi = vals[Math.floor((vals.length - 1) * 0.98)];
    const span = hi - lo || 1, top = o.levels - 1;
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) {
      const i = (my0 + y) * W + mx0 + x;
      if (owner[i] !== id) continue;
      const v = Math.min(1, Math.max(0, (d[y * mw + x] - lo) / span));
      out[i] = Math.round((Math.round(v * top) * 255) / top);
    }
  }
  opts.onProgress?.(regions.length, regions.length);
  return { width: W, height: H, data: out };
}

/** PNG gris de 8 bits de un mapa de profundidad (spec §10.1). */
export function encodeDepthPng(map: { width: number; height: number; data: Uint8Array }): Uint8Array {
  const { width, height, data } = map;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) { rgba[i * 4] = rgba[i * 4 + 1] = rgba[i * 4 + 2] = data[i]; rgba[i * 4 + 3] = 255; }
  return encodePng({ width, height, data: rgba }, true);
}

export interface MotionOptions {
  /** Banda quieta junto a cada borde, en fracción del lado corto de la región. */
  fixed: number;
  /** Transición suave hasta el movimiento completo, en fracción del lado corto de la región. */
  shoulder: number;
}

export const DEFAULT_MOTION: MotionOptions = { fixed: 0.012, shoulder: 0.06 };

/**
 * Máscara de movimiento del lector (spec §10.1), en una rejilla `W × H`: por píxel, cuánto se mueve
 * (0–255; 0 en bordes, calles y textos, con transición suave) y a qué viñeta pertenece (`owner`),
 * para que un rayo nunca tome píxeles de otra. Distancia de chaflán a cualquier frontera.
 */
export function motionMask(panels: Shape[], texts: Shape[], W: number, H: number, o: Partial<MotionOptions> = {}): { weight: Uint8Array; owner: Uint8Array } {
  const { fixed, shoulder } = { ...DEFAULT_MOTION, ...o };
  const { owner, still } = depthRegions(panels, texts, W, H);
  const moving = new Uint8Array(W * H);
  for (let i = 0; i < moving.length; i++) moving[i] = still[i] ? 0 : owner[i];
  const d = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, id = moving[i];
    d[i] = !id || x === 0 || y === 0 || x === W - 1 || y === H - 1 || moving[i - 1] !== id || moving[i + 1] !== id || moving[i - W] !== id || moving[i + W] !== id ? 0 : 1e9;
  }
  const D = Math.SQRT2;
  for (let y = 1; y < H; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; d[i] = Math.min(d[i], d[i - 1] + 1, d[i - W] + 1, d[i - W - 1] + D, d[i - W + 1] + D); }
  for (let y = H - 2; y >= 0; y--) for (let x = W - 2; x > 0; x--) { const i = y * W + x; d[i] = Math.min(d[i], d[i + 1] + 1, d[i + W] + 1, d[i + W - 1] + D, d[i + W + 1] + D); }
  const shortSide = new Float32Array(256).fill(Math.min(W, H));
  panels.slice(0, 255).forEach((s, k) => { const b = bbox(s); shortSide[k + 1] = Math.max(1, Math.min(b.w * W, b.h * H)); });
  const weight = new Uint8Array(W * H);
  for (let i = 0; i < weight.length; i++) {
    const id = owner[i];
    if (!id || still[i]) continue;
    const s = shortSide[id], f = Math.max(1, s * fixed), sh = Math.max(2, s * shoulder);
    const t = Math.min(1, Math.max(0, (d[i] - f) / sh));
    weight[i] = Math.round(255 * t * t * (3 - 2 * t));
  }
  return { weight, owner };
}

/**
 * Comprueba la salida del modelo: con valores no finitos o plana no sirve (drivers que calculan mal en
 * fp16, por ejemplo). Lanza un error si es así.
 */
export function checkDepthOutput(d: Float32Array): void {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < d.length; i += 7) {
    const v = d[i];
    if (!Number.isFinite(v)) throw new Error('resultado anómalo (valores no finitos)');
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!(hi - lo > 1e-6)) throw new Error('resultado anómalo (mapa plano)');
}

/**
 * Huella de lo que determina el mapa de una página: sus viñetas y sus textos. Si cambia después de
 * calcular el mapa, el mapa está desactualizado.
 */
export function depthKey(page: { panels?: { shape: Shape }[]; texts?: { shape: Shape }[] }): string {
  return JSON.stringify([(page.panels ?? []).map((p) => p.shape), (page.texts ?? []).map((t) => t.shape)]);
}

/** Huella corta (FNV-1a) de unos bytes. */
function hash8(b: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) h = Math.imul(h ^ b[i], 0x01000193);
  return (h >>> 0).toString(16).padStart(8, '0');
}

/** Nombre del mapa de una página dentro de `koma.pack`: cambia si cambia el contenido (`depth/p3-1a2b3c4d.png`). */
export function depthResourceName(pageId: string, png: Uint8Array): string {
  return `depth/${pageId.replace(/[^\p{L}\p{N}._-]+/gu, '-')}-${hash8(png)}.png`;
}
