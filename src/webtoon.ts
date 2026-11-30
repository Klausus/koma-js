// Importador de webtoon: tramos de una tira vertical → Koma "scrolled", con detección de viñetas.
// Los tramos se conservan intactos (sin recodificar): las viñetas que cruzan de un tramo a otro
// se expresan con desbordamiento (spec §6.5.1). Volver a cortar entre viñetas es tarea del editor.
import { importImages, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import type { Decoder, Pixels } from './pixels.ts';
import type { Page, Panel } from './types.ts';

export interface WebtoonOptions extends Omit<ImportOptions, 'detectSpreads'> {
  /** Decodificador de imágenes para detectar viñetas. Sin él, solo se crean los tramos. */
  decode?: Decoder;
  /** Ajustes de la detección. */
  detection?: Partial<DetectionOptions>;
}

export interface DetectionOptions {
  /** Diferencia máxima por canal para considerar dos colores iguales (0–255). */
  tolerance: number;
  /** Proporción mínima de muestras iguales para que una fila cuente como hueco. */
  uniformity: number;
  /** Alto mínimo de un hueco entre viñetas, en proporción al ancho de la tira. */
  minGap: number;
  /** Alto mínimo de una viñeta, en proporción al ancho de la tira. */
  minPanel: number;
}

// uniformity 0.998: un hueco no puede tener casi ningún píxel distinto del fondo (~1 de cada 500),
// para que el contorno fino de un bocadillo blanco sobre fondo blanco cuente como contenido.
// minGap 0.02: une las líneas de un mismo texto y sigue separando viñetas (huecos típicos > 2,5 %).
const DEFAULT_DETECTION: DetectionOptions = { tolerance: 24, uniformity: 0.998, minGap: 0.02, minPanel: 0.04 };

/** Viñeta detectada en coordenadas de la tira (unidades del ancho del primer tramo). */
export interface StripPanel { top: number; bottom: number; x0: number; x1: number }

const near = (d: Uint8Array, i: number, r: number, g: number, b: number, tol: number) =>
  Math.abs(d[i] - r) <= tol && Math.abs(d[i + 1] - g) <= tol && Math.abs(d[i + 2] - b) <= tol;

/**
 * Detector de viñetas en streaming: recibe los tramos de uno en uno (escalados al ancho del primero)
 * y solo guarda el estado del bloque en curso, así que la memoria no depende de la longitud de la tira.
 */
export class StripDetector {
  private readonly o: DetectionOptions;
  private W = 0;
  private acc = 0;
  readonly starts: number[] = [];
  readonly heights: number[] = [];
  readonly panels: StripPanel[] = [];
  /** Bloque de contenido en curso. */
  private block: { top: number; bottom: number; x0: number; x1: number } | null = null;
  private gapRun = 0;
  private bg: [number, number, number] | null = null;

  constructor(opts: Partial<DetectionOptions> = {}) {
    this.o = { ...DEFAULT_DETECTION, ...opts };
  }

  addSlice(s: Pixels): void {
    if (!this.W) this.W = s.width;
    const scale = this.W / s.width;
    this.starts.push(this.acc);
    this.heights.push(s.height * scale);
    const step = Math.max(1, Math.floor(s.width / 400));
    const boundsStep = Math.max(1, Math.round(2 / scale)); // una fila de cada ~2 unidades de la tira
    const minGap = this.o.minGap * this.W;
    // Primera pasada: filas uniformes y su color. Un hueco es una fila uniforme del color de fondo
    // de la tira (blanco, negro o el color uniforme más frecuente del tramo); una franja lisa de otro
    // color (el fondo azul de una viñeta) es contenido.
    const uniform = new Uint8Array(s.height);
    const counts = new Map<number, { n: number; c: [number, number, number] }>();
    for (let y = 0; y < s.height; y++) {
      const base = y * s.width * 4;
      const r = s.data[base], g = s.data[base + 1], b = s.data[base + 2];
      let same = 0, total = 0;
      for (let x = 0; x < s.width; x += step) {
        total++;
        if (near(s.data, base + x * 4, r, g, b, this.o.tolerance)) same++;
      }
      if (same / total >= this.o.uniformity) {
        uniform[y] = 1;
        const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        const e = counts.get(key);
        if (e) e.n++; else counts.set(key, { n: 1, c: [r, g, b] });
      }
    }
    const dominant = [...counts.values()].sort((a, b) => b.n - a.n)[0]?.c;
    const tol = this.o.tolerance;
    const isBackground = (r: number, g: number, b: number) =>
      (r >= 255 - tol && g >= 255 - tol && b >= 255 - tol) || (r <= tol && g <= tol && b <= tol) ||
      (!!dominant && Math.abs(r - dominant[0]) <= tol && Math.abs(g - dominant[1]) <= tol && Math.abs(b - dominant[2]) <= tol);

    for (let y = 0; y < s.height; y++) {
      const base = y * s.width * 4;
      const r = s.data[base], g = s.data[base + 1], b = s.data[base + 2];
      const top = this.acc + y * scale;
      if (uniform[y] && isBackground(r, g, b)) {
        // Hueco: cierra el bloque si el hueco ya es lo bastante alto.
        if (this.block) {
          this.gapRun += scale;
          if (this.gapRun >= minGap) this.closeBlock();
        }
        this.bg = [r, g, b];
        continue;
      }
      if (!this.block) this.block = { top, bottom: top + scale, x0: 1, x1: 0 };
      this.block.bottom = top + scale;
      this.gapRun = 0;
      if (y % boundsStep === 0) {
        // Bordes izquierdo y derecho: lo que se distingue del color del hueco anterior.
        const [br, bgc, bb] = this.bg ?? [r, g, b];
        let left = -1, right = -1;
        for (let x = 0; x < s.width; x++) if (!near(s.data, base + x * 4, br, bgc, bb, this.o.tolerance)) { left = x; break; }
        if (left >= 0) {
          for (let x = s.width - 1; x >= left; x--) if (!near(s.data, base + x * 4, br, bgc, bb, this.o.tolerance)) { right = x + 1; break; }
          this.block.x0 = Math.min(this.block.x0, left / s.width);
          this.block.x1 = Math.max(this.block.x1, right / s.width);
        }
      }
    }
    this.acc += s.height * scale;
  }

  /**
   * Tramo que no se ha podido decodificar: cuenta como contenido sin huecos, de borde a borde, para
   * que la detección siga con el resto de la tira y las posiciones de los tramos siguientes cuadren.
   */
  addOpaqueSlice(width: number, height: number): void {
    if (!this.W) this.W = width;
    const scale = this.W / width;
    this.starts.push(this.acc);
    this.heights.push(height * scale);
    const top = this.acc, bottom = this.acc + height * scale;
    if (!this.block) this.block = { top, bottom, x0: 0, x1: 1 };
    else { this.block.bottom = bottom; this.block.x0 = 0; this.block.x1 = 1; }
    this.gapRun = 0;
    this.acc = bottom;
  }

  private closeBlock() {
    const b = this.block!;
    this.block = null;
    this.gapRun = 0;
    if (b.x1 > b.x0) this.blocks.push({ ...b });
  }

  /** Bloques de contenido en bruto (solo cuatro números cada uno), antes de unir y filtrar. */
  private readonly blocks: StripPanel[] = [];

  finish(): { panels: StripPanel[]; starts: number[]; heights: number[] } {
    if (this.block) this.closeBlock();
    // Las líneas de un mismo texto (cartelas, onomatopeyas) son bloques pequeños, muy cercanos y
    // alineados: se unen. Las viñetas grandes no se tocan.
    const W = this.W, small = (p: StripPanel) => p.bottom - p.top < 2 * this.o.minPanel * W;
    const merged: StripPanel[] = [];
    for (const b of this.blocks) {
      const prev = merged.at(-1);
      if (prev && small(prev) && small(b) && b.top - prev.bottom < 3 * this.o.minGap * W && b.x0 < prev.x1 && prev.x0 < b.x1) {
        prev.bottom = b.bottom;
        prev.x0 = Math.min(prev.x0, b.x0);
        prev.x1 = Math.max(prev.x1, b.x1);
      } else {
        merged.push({ ...b });
      }
    }
    this.panels.push(...merged.filter((p) => p.bottom - p.top >= this.o.minPanel * W));
    return { panels: this.panels, starts: this.starts, heights: this.heights };
  }
}

/** Detecta viñetas en una tira ya decodificada (atajo de StripDetector). */
export function detectStripPanels(slices: Pixels[], opts: Partial<DetectionOptions> = {}): { panels: StripPanel[]; starts: number[]; heights: number[] } {
  const d = new StripDetector(opts);
  for (const s of slices) d.addSlice(s);
  return d.finish();
}

const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/**
 * Convierte las viñetas detectadas en viñetas de cada tramo. Cada viñeta se ancla en el tramo donde
 * empieza; si acaba en otro, desborda (spec §6.5.1). Con tramos de anchos distintos no se puede
 * desbordar (S22): la viñeta se parte en un trozo por tramo.
 */
export function assignPanels(pages: Page[], detected: StripPanel[], starts: number[], heights: number[], warnings: string[]): void {
  const sameWidth = new Set(pages.map((p) => p.width)).size === 1;
  const anchor = (y: number) => {
    let k = 0;
    while (k + 1 < starts.length && starts[k + 1] <= y + 1e-6) k++;
    return k;
  };
  let split = 0;
  const add = (k: number, top: number, bottom: number, x0: number, x1: number) => {
    const page = pages[k];
    const panels = (page.panels ??= []) as Panel[];
    panels.push({
      id: `${page.id}-v${panels.length + 1}`,
      shape: { type: 'rect', x: r4(x0), y: r4((top - starts[k]) / heights[k]), w: r4(x1 - x0), h: r4((bottom - top) / heights[k]) },
    });
  };
  for (const d of detected) {
    const k = anchor(d.top);
    const last = anchor(d.bottom - 1e-6);
    if (last === k || sameWidth) add(k, d.top, d.bottom, d.x0, d.x1);
    else {
      split++;
      for (let j = k; j <= last; j++) add(j, Math.max(d.top, starts[j]), Math.min(d.bottom, starts[j] + heights[j]), d.x0, d.x1);
    }
  }
  if (split) warnings.push(`Los tramos no tienen el mismo ancho: ${split} viñeta(s) que cruzaban tramos se han partido en trozos, porque no se puede desbordar (spec §6.5.1, S22).`);
}

/** Importa una tira vertical (webtoon): tramos intactos, layout "scrolled" y viñetas detectadas. */
export async function importWebtoon(input: InputFile[], opts: WebtoonOptions = {}): Promise<ImportResult> {
  const { decode, detection, ...rest } = opts;
  const result = await importImages(input, { ...rest, readingDirection: rest.readingDirection ?? 'ltr', detectSpreads: false });
  const m = result.manifest;
  m.metadata = { ...m.metadata, layout: 'scrolled' };
  result.warnings = result.warnings.filter((w) => !/se asume de izquierda a derecha/.test(w));
  if (new Set(m.pages.map((p) => p.width)).size > 1) {
    result.warnings.push('Los tramos tienen anchos distintos; un lector los escalará al ancho del primero (S22).');
  }
  if (!decode) return result;

  const byName = new Map(result.files.map((f) => [f.name, f]));
  const detector = new StripDetector(detection);
  const undecodable: string[] = [];
  for (const p of m.pages) {
    // Un tramo cada vez: se decodifica, se analiza y se libera.
    const px = await decode(await byName.get(p.image)!.read(), p.image);
    if (px && px.width === p.width && px.height === p.height) detector.addSlice(px);
    else { undecodable.push(p.image); detector.addOpaqueSlice(p.width, p.height); }
  }
  if (undecodable.length) {
    const list = undecodable.slice(0, 3).map((n) => `«${n}»`).join(', ') + (undecodable.length > 3 ? '...' : '');
    result.warnings.push(`${undecodable.length} tramo(s) no se han podido decodificar (${list}): cuentan como contenido sin huecos y no se cortan viñetas dentro de ellos. En Node, WebP y GIF necesitan sips (macOS), PowerShell (Windows), dwebp, ImageMagick o ffmpeg.`);
  }
  const { panels, starts, heights } = detector.finish();
  assignPanels(m.pages, panels, starts, heights, result.warnings);
  if (!panels.length) result.warnings.push('No se ha detectado ninguna viñeta (¿tira sin huecos entre viñetas?).');
  return result;
}
