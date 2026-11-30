// Transformación opcional de las imágenes de página al importar: formato (JPEG, PNG, WebP), calidad,
// tamaño máximo y escala de grises, a mano o con presets. Universal: la decodificación y la
// codificación las aporta quien llama (en Node, nodeDecoder y nodeEncoder).
//
// Las coordenadas de Koma son proporcionales (0–1), así que reducir una página no toca viñetas ni
// regiones: solo cambian width/height de la página y, si cambia el formato, el nombre del fichero.
import type { ImportResult, InputFile } from './import.ts';
import { imageInfo } from './imagesize.ts';
import type { Decoder, Pixels } from './pixels.ts';
import type { Manifest } from './types.ts';

export type ImageFormat = 'jpeg' | 'png' | 'webp';

export interface ImageTransform {
  /** Formato de salida. Sin él, cada imagen conserva el suyo. */
  format?: ImageFormat;
  /** Calidad de JPEG y WebP (1–100). Por defecto, 85. */
  quality?: number;
  /** Ancho máximo en píxeles (nunca se amplía). En una doble página se permite el doble. */
  maxWidth?: number;
  /** Alto máximo en píxeles (nunca se amplía). En una tira vertical (webtoon) no se aplica. */
  maxHeight?: number;
  /** Escala de grises (lectores de tinta electrónica en blanco y negro). */
  grayscale?: boolean;
}

export interface Preset {
  description: string;
  /** Para cómic y manga por páginas. */
  paged: ImageTransform;
  /** Para tiras verticales (layout "scrolled"): se limita el ancho, no el alto. */
  scrolled: ImageTransform;
  /** Formato si el preferido no está disponible (WebP sin codificador). */
  fallbackFormat?: ImageFormat;
}

export const PRESETS: Record<string, Preset> = {
  tablet: {
    description: 'Tabletas: JPEG 90, alto máximo 2560 px (webtoon: ancho máximo 1440 px).',
    paged: { format: 'jpeg', quality: 90, maxHeight: 2560 },
    scrolled: { format: 'jpeg', quality: 90, maxWidth: 1440 },
  },
  movil: {
    description: 'Móviles y lectores de tinta electrónica en color: JPEG 80, alto máximo 2000 px (webtoon: ancho máximo 1080 px).',
    paged: { format: 'jpeg', quality: 80, maxHeight: 2000 },
    scrolled: { format: 'jpeg', quality: 80, maxWidth: 1080 },
  },
  'ereader-bn': {
    description: 'Lectores de tinta electrónica en blanco y negro: como movil, en escala de grises.',
    paged: { format: 'jpeg', quality: 80, maxHeight: 2000, grayscale: true },
    scrolled: { format: 'jpeg', quality: 80, maxWidth: 1080, grayscale: true },
  },
  ligero: {
    description: 'Lo mínimo que ocupe: WebP 75, alto máximo 1600 px (webtoon: ancho máximo 800 px). Sin codificador WebP, JPEG 75.',
    paged: { format: 'webp', quality: 75, maxHeight: 1600 },
    scrolled: { format: 'webp', quality: 75, maxWidth: 800 },
    fallbackFormat: 'jpeg',
  },
};
/** Otros nombres de los presets. */
export const PRESET_ALIASES: Record<string, string> = { ereader: 'movil', 'e-reader': 'movil', 'ereader-bw': 'ereader-bn', bn: 'ereader-bn' };

/** Codifica píxeles RGBA en un formato. undefined si no hay codificador para él. */
export type Encoder = (px: Pixels, format: ImageFormat, quality: number, grayscale: boolean) => Promise<Uint8Array | undefined> | Uint8Array | undefined;

export interface TransformOptions extends ImageTransform {
  /** Nombre de un preset; los demás campos lo modifican (p. ej. ligero con quality 70). */
  preset?: string;
  decode: Decoder;
  encode: Encoder;
  /** ¿Hay codificador para este formato? (para avisar antes de empezar y aplicar el formato de reserva). */
  canEncode?: (format: ImageFormat) => boolean | Promise<boolean>;
  /** Se llama cada vez que se procesa una página. */
  onProgress?: (done: number, total: number) => void;
}

export interface TransformStats {
  pages: number;
  recoded: number;
  /** Imágenes que se dejan como estaban (ya cumplían, o recomprimir no reducía). */
  kept: number;
  bytesIn: number;
  bytesOut: number;
}

export interface TransformResult extends ImportResult {
  /** Se completa al escribir el CBZ (las imágenes se procesan una a una al leerlas). */
  stats: TransformStats;
  /** Ajustes aplicados de verdad (preset, formato de reserva y tira vertical incluidos). */
  effective: ImageTransform & { preset?: string };
}

const EXT: Record<ImageFormat, string> = { jpeg: 'jpg', png: 'png', webp: 'webp' };
const TYPE: Record<ImageFormat, string> = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** Ajustes efectivos: preset (según el tipo de obra) más los campos indicados a mano. */
export function resolveTransform(opts: ImageTransform & { preset?: string }, scrolled: boolean): { transform: ImageTransform; fallbackFormat?: ImageFormat; preset?: string } {
  let preset: Preset | undefined;
  let name: string | undefined;
  if (opts.preset && opts.preset !== 'original') {
    name = PRESET_ALIASES[opts.preset] ?? opts.preset;
    preset = PRESETS[name];
    if (!preset) throw new Error(`Preset desconocido: «${opts.preset}». Disponibles: original, ${Object.keys(PRESETS).join(', ')}.`);
  }
  const base = preset ? (scrolled ? preset.scrolled : preset.paged) : {};
  const pick = <K extends keyof ImageTransform>(k: K) => (opts[k] !== undefined ? opts[k] : base[k]);
  const transform: ImageTransform = {
    format: pick('format'), quality: pick('quality'), maxWidth: pick('maxWidth'), maxHeight: pick('maxHeight'), grayscale: pick('grayscale'),
  };
  return { transform, fallbackFormat: opts.format ? undefined : preset?.fallbackFormat, preset: name };
}

/** ¿Hace algo esta transformación? */
export const isIdentity = (t: ImageTransform) => !t.format && !t.maxWidth && !t.maxHeight && !t.grayscale;

/**
 * Tamaño de destino de una página. Nunca se amplía. Una doble página puede medir el doble de ancho.
 * En una tira vertical se usa la misma escala para todos los tramos (ver transformImages).
 */
export function targetSize(width: number, height: number, t: ImageTransform, spread = false): { width: number; height: number; scale: number } {
  let scale = 1;
  if (t.maxWidth) scale = Math.min(scale, (t.maxWidth * (spread ? 2 : 1)) / width);
  if (t.maxHeight) scale = Math.min(scale, t.maxHeight / height);
  if (scale >= 1) return { width, height, scale: 1 };
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)), scale };
}

/**
 * Reduce una imagen promediando áreas (cada píxel de destino es la media ponderada de los de origen
 * que cubre). Es el método correcto para reducir: sin aliasing ni pérdida de líneas finas. Procesa
 * fila a fila, así que la memoria extra es mínima. Solo reduce (w ≤ ancho, h ≤ alto).
 */
export function resizeArea(px: Pixels, w: number, h: number): Pixels {
  const { width: W, height: H, data } = px;
  if (w === W && h === H) return px;
  const sx = W / w, sy = H / h;
  // Pesos horizontales: para cada x de destino, el rango de origen y la fracción de los extremos.
  const x0 = new Int32Array(w), x1 = new Int32Array(w), f0 = new Float32Array(w), f1 = new Float32Array(w);
  for (let x = 0; x < w; x++) {
    const a = x * sx, b = (x + 1) * sx;
    x0[x] = Math.floor(a); x1[x] = Math.min(W - 1, Math.ceil(b) - 1);
    f0[x] = 1 - (a - x0[x]); f1[x] = b - x1[x];
    if (x0[x] === x1[x]) { f0[x] = b - a; f1[x] = 0; }
  }
  const out = new Uint8Array(w * h * 4);
  const acc = new Float32Array(w * 4);
  const row = new Float32Array(w * 4);
  let yOut = 0, covered = 0;
  for (let y = 0; y < H && yOut < h; y++) {
    // Fila de origen reducida en horizontal.
    const base = y * W * 4;
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let s = x0[x]; s <= x1[x]; s++) {
        const wgt = s === x0[x] ? f0[x] : s === x1[x] ? f1[x] : 1;
        const i = base + s * 4;
        r += data[i] * wgt; g += data[i + 1] * wgt; b += data[i + 2] * wgt; a += data[i + 3] * wgt;
      }
      row[x * 4] = r / sx; row[x * 4 + 1] = g / sx; row[x * 4 + 2] = b / sx; row[x * 4 + 3] = a / sx;
    }
    // Reparto vertical: la fila y cubre [y, y+1) en origen; la fila de destino yOut, [yOut·sy, (yOut+1)·sy).
    let start = y;
    while (start < y + 1 && yOut < h) {
      const end = Math.min(y + 1, (yOut + 1) * sy);
      const wgt = end - start;
      for (let i = 0; i < w * 4; i++) acc[i] += row[i] * wgt;
      covered += wgt;
      start = end;
      if (end >= (yOut + 1) * sy - 1e-9) {
        const o = yOut * w * 4;
        for (let i = 0; i < w * 4; i++) out[o + i] = Math.min(255, Math.max(0, Math.round(acc[i] / covered)));
        acc.fill(0);
        covered = 0;
        yOut++;
      }
    }
  }
  // La última fila puede quedarse sin cerrar por redondeo.
  if (yOut < h && covered > 0) {
    const o = yOut * w * 4;
    for (let i = 0; i < w * 4; i++) out[o + i] = Math.min(255, Math.max(0, Math.round(acc[i] / covered)));
  }
  return { width: w, height: h, data: out };
}

/**
 * Aplica la transformación a un resultado de importación: actualiza el manifiesto (tamaños y
 * nombres) y envuelve los ficheros de página para que se conviertan uno a uno al escribir el CBZ.
 * Si el formato no cambia y no hay que reducir, se conserva la imagen original cuando recomprimirla
 * no la hace más pequeña.
 */
export async function transformImages(result: ImportResult, opts: TransformOptions): Promise<TransformResult> {
  const m: Manifest = structuredClone(result.manifest);
  const scrolled = m.metadata?.layout === 'scrolled';
  const warnings = [...result.warnings];
  const stats: TransformStats = { pages: m.pages.length, recoded: 0, kept: 0, bytesIn: 0, bytesOut: 0 };
  const { transform: t, fallbackFormat, preset } = resolveTransform(opts, scrolled);
  if (isIdentity(t)) return { ...result, manifest: m, warnings, stats, effective: { ...t, preset } };
  if (t.format && opts.canEncode && !(await opts.canEncode(t.format))) {
    if (fallbackFormat) {
      warnings.push(`No hay codificador ${t.format.toUpperCase()} (cwebp, ImageMagick o ffmpeg con libwebp): se usa ${fallbackFormat.toUpperCase()}.`);
      t.format = fallbackFormat;
    } else {
      throw new Error(`No hay ningún programa para codificar ${t.format.toUpperCase()} (instala cwebp —paquete webp—, ImageMagick o ffmpeg con libwebp).`);
    }
  }
  const quality = Math.min(100, Math.max(1, Math.round(t.quality ?? 85)));
  if (scrolled && t.maxHeight) {
    warnings.push('En una tira vertical no se limita el alto (cada tramo mide lo que mide): se ignora el alto máximo.');
    t.maxHeight = undefined;
  }
  // Tira vertical: la misma escala en todos los tramos, para que sigan midiendo lo mismo de ancho y
  // el desbordamiento de las viñetas (en altos de página) siga cuadrando.
  const stripScale = scrolled && t.maxWidth ? Math.min(1, t.maxWidth / Math.max(...m.pages.map((p) => p.width))) : 1;

  const names = new Set(result.files.map((f) => f.name));
  const renamed = new Map<string, string>();
  const plans = new Map<string, { width: number; height: number; resize: boolean; format?: ImageFormat }>();
  for (const p of m.pages) {
    const size = scrolled
      ? (stripScale < 1 ? { width: Math.max(1, Math.round(p.width * stripScale)), height: Math.max(1, Math.round(p.height * stripScale)), scale: stripScale } : { width: p.width, height: p.height, scale: 1 })
      : targetSize(p.width, p.height, t, !!p.spread);
    let name = p.image;
    if (t.format) {
      const ext = EXT[t.format];
      if (!name.toLowerCase().endsWith(`.${ext}`) && !(t.format === 'jpeg' && /\.jpe?g$/i.test(name))) {
        const stem = name.replace(/\.[^./]+$/, '');
        name = `${stem}.${ext}`;
        for (let n = 2; names.has(name); n++) name = `${stem}-${n}.${ext}`;
        names.add(name);
        renamed.set(p.image, name);
      }
    }
    plans.set(p.image, { width: size.width, height: size.height, resize: size.scale < 1, format: t.format });
    p.width = size.width;
    p.height = size.height;
    p.image = name;
  }

  let done = 0;
  const files: InputFile[] = [];
  for (const f of result.files) {
    const plan = plans.get(f.name);
    if (!plan) { files.push(f); continue; }
    const outName = renamed.get(f.name) ?? f.name;
    files.push({
      name: outName,
      read: async () => {
        const original = await f.read();
        stats.bytesIn += original.length;
        const srcType = imageInfo(original)?.mediaType;
        const target = plan.format ?? (srcType === 'image/png' ? 'png' : srcType === 'image/webp' ? 'webp' : 'jpeg');
        const sameFormat = srcType === TYPE[target];
        let out = original;
        if (plan.resize || !sameFormat || t.grayscale || plan.format) {
          const px = await opts.decode(original, f.name);
          if (!px) throw new Error(`«${f.name}»: no se puede decodificar para convertirla.`);
          const small = plan.resize ? resizeArea(px, plan.width, plan.height) : px;
          const encoded = await opts.encode(small, target, quality, !!t.grayscale);
          if (!encoded) throw new Error(`«${f.name}»: no se puede codificar en ${target.toUpperCase()}.`);
          // Mismo formato, mismo tamaño y sin pasar a gris: si no reduce, se queda el original.
          out = !plan.resize && sameFormat && !t.grayscale && encoded.length >= original.length ? original : encoded;
        }
        if (out === original) stats.kept++; else stats.recoded++;
        stats.bytesOut += out.length;
        opts.onProgress?.(++done, plans.size);
        return out;
      },
    });
  }
  // Ficheros que nombraban las imágenes por su nombre original dejan de cuadrar.
  if (renamed.size) {
    const stale = files.filter((f) => /\.acbf$/i.test(f.name));
    if (stale.length) warnings.push(`El .acbf original no se incluye: sus imágenes cambian de nombre al cambiar de formato.`);
    for (const s of stale) files.splice(files.indexOf(s), 1);
  }
  return { ...result, manifest: m, files, warnings, stats, effective: { ...t, quality, preset } };
}
