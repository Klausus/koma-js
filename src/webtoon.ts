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

const DEFAULT_DETECTION: DetectionOptions = { tolerance: 24, uniformity: 0.985, minGap: 0.01, minPanel: 0.04 };

/** Viñeta detectada en coordenadas de la tira (unidades del ancho del primer tramo). */
export interface StripPanel { top: number; bottom: number; x0: number; x1: number }

const near = (d: Uint8Array, i: number, r: number, g: number, b: number, tol: number) =>
  Math.abs(d[i] - r) <= tol && Math.abs(d[i + 1] - g) <= tol && Math.abs(d[i + 2] - b) <= tol;

/**
 * Detecta viñetas en una tira formada por tramos pegados (escalados al ancho del primero).
 * Devuelve sus límites en coordenadas de la tira y la posición donde empieza cada tramo.
 */
export function detectStripPanels(slices: Pixels[], opts: Partial<DetectionOptions> = {}): { panels: StripPanel[]; starts: number[]; heights: number[] } {
  const o = { ...DEFAULT_DETECTION, ...opts };
  const W = slices[0]?.width ?? 1;
  const starts: number[] = [];
  const heights: number[] = [];
  // Filas de toda la tira: posición, si es hueco y su color.
  const rows: { y: number; h: number; slice: number; row: number; gap: boolean; color: [number, number, number] }[] = [];
  let acc = 0;
  slices.forEach((s, k) => {
    const scale = W / s.width;
    starts.push(acc);
    heights.push(s.height * scale);
    const step = Math.max(1, Math.floor(s.width / 400));
    for (let y = 0; y < s.height; y++) {
      const base = y * s.width * 4;
      const r = s.data[base], g = s.data[base + 1], b = s.data[base + 2];
      let same = 0, total = 0;
      for (let x = 0; x < s.width; x += step) {
        total++;
        if (near(s.data, base + x * 4, r, g, b, o.tolerance)) same++;
      }
      rows.push({ y: acc + y * scale, h: scale, slice: k, row: y, gap: same / total >= o.uniformity, color: [r, g, b] });
    }
    acc += s.height * scale;
  });

  // Bloques de contenido separados por huecos de altura suficiente.
  const minGap = o.minGap * W, minPanel = o.minPanel * W;
  const blocks: { from: number; to: number }[] = [];
  let start = -1, gapRun = 0, lastContent = -1;
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].gap) {
      if (start < 0) start = i;
      lastContent = i;
      gapRun = 0;
    } else if (start >= 0) {
      gapRun += rows[i].h;
      if (gapRun >= minGap) { blocks.push({ from: start, to: lastContent }); start = -1; gapRun = 0; }
    }
  }
  if (start >= 0) blocks.push({ from: start, to: lastContent });

  const panels: StripPanel[] = [];
  for (const { from, to } of blocks) {
    const top = rows[from].y, bottom = rows[to].y + rows[to].h;
    if (bottom - top < minPanel) continue;
    // Color de fondo: el del hueco anterior (o posterior); si no hay, el de la esquina.
    const ref = rows[from - 1]?.gap ? rows[from - 1] : rows[to + 1]?.gap ? rows[to + 1] : rows[from];
    const [r, g, b] = ref.color;
    let x0 = 1, x1 = 0;
    const rowStep = Math.max(1, Math.floor((to - from) / 200));
    for (let i = from; i <= to; i += rowStep) {
      const s = slices[rows[i].slice];
      const base = rows[i].row * s.width * 4;
      let left = -1, right = -1;
      for (let x = 0; x < s.width; x++) if (!near(s.data, base + x * 4, r, g, b, o.tolerance)) { left = x; break; }
      if (left < 0) continue;
      for (let x = s.width - 1; x >= left; x--) if (!near(s.data, base + x * 4, r, g, b, o.tolerance)) { right = x + 1; break; }
      x0 = Math.min(x0, left / s.width);
      x1 = Math.max(x1, right / s.width);
    }
    if (x1 > x0) panels.push({ top, bottom, x0, x1 });
  }
  return { panels, starts, heights };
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
  const slices: Pixels[] = [];
  for (const p of m.pages) {
    const px = await decode(await byName.get(p.image)!.read(), p.image);
    if (!px) {
      result.warnings.push(`«${p.image}»: no se puede decodificar; no se detectan viñetas.`);
      return result;
    }
    slices.push(px);
  }
  const { panels, starts, heights } = detectStripPanels(slices, detection);
  assignPanels(m.pages, panels, starts, heights, result.warnings);
  if (!panels.length) result.warnings.push('No se ha detectado ninguna viñeta (¿tira sin huecos entre viñetas?).');
  return result;
}
