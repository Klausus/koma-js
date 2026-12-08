// Preparación de una región para el OCR, sin dependencias del navegador (se prueba en Node): recorte
// con lo de fuera de la forma en blanco, máscara, grises y el tensor de cada línea para PP-OCRv5.
import type { Shape } from '../types.ts';
import { joinLines, keepLine, letterHeight, lineParts, otsu, textLines } from './lines.ts';
import { fixInvertedMarks, usesInvertedMarks } from './orthography.ts';
import { cleanSpanish, isSpanish } from './spanish.ts';

export interface Rgba { width: number; height: number; data: Uint8Array | Uint8ClampedArray }

/** ¿Está el punto (normalizado a la página) dentro de la forma? */
export function insideShape(s: Shape, x: number, y: number): boolean {
  if (s.type === 'rect') return x >= s.x && x <= s.x + s.w && y >= s.y && y <= s.y + s.h;
  if (s.type === 'ellipse') return s.rx > 0 && s.ry > 0 && ((x - s.cx) / s.rx) ** 2 + ((y - s.cy) / s.ry) ** 2 <= 1;
  const p = s.points;
  let c = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if ((p[i][1] > y) !== (p[j][1] > y) && x < ((p[j][0] - p[i][0]) * (y - p[i][1])) / (p[j][1] - p[i][1]) + p[i][0]) c = !c;
  }
  return c;
}

/** Rectángulo de la forma en píxeles de la página. */
export function shapeBox(s: Shape, pw: number, ph: number) {
  const [x0, y0, x1, y1] = s.type === 'rect' ? [s.x, s.y, s.x + s.w, s.y + s.h]
    : s.type === 'ellipse' ? [s.cx - s.rx, s.cy - s.ry, s.cx + s.rx, s.cy + s.ry]
    : [Math.min(...s.points.map((p) => p[0])), Math.min(...s.points.map((p) => p[1])), Math.max(...s.points.map((p) => p[0])), Math.max(...s.points.map((p) => p[1]))];
  const X0 = Math.max(0, Math.floor(x0 * pw)), Y0 = Math.max(0, Math.floor(y0 * ph));
  const X1 = Math.min(pw, Math.ceil(x1 * pw)), Y1 = Math.min(ph, Math.ceil(y1 * ph));
  return { x: X0, y: Y0, w: Math.max(0, X1 - X0), h: Math.max(0, Y1 - Y0) };
}

/**
 * La región recortada (`crop`, con su esquina en `box` de la página) con lo de fuera de la forma en
 * blanco, la máscara y los grises para buscar las líneas.
 */
export function prepareRegion(crop: Rgba, box: { x: number; y: number }, s: Shape, pw: number, ph: number) {
  const { width: w, height: h } = crop;
  const data = new Uint8Array(crop.data);
  const gray = new Uint8Array(w * h), mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    const ok = insideShape(s, (box.x + x + 0.5) / pw, (box.y + y + 0.5) / ph);
    if (ok) {
      mask[i] = 1;
      gray[i] = Math.round(data[i * 4] * 0.299 + data[i * 4 + 1] * 0.587 + data[i * 4 + 2] * 0.114);
    } else {
      gray[i] = 255;
      data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
    }
  }
  // Texto claro sobre fondo oscuro (cartelas negras, pensamientos, onomatopeyas sobre una mancha): si
  // lo oscuro es la mayor parte de la forma, se invierte, porque las líneas se buscan como tinta oscura
  // sobre papel y el modelo lee mejor así. Si no, el fondo contaba como una mancha enorme de tinta y no
  // salía ninguna línea.
  if (lightOnDark(gray, mask)) {
    for (let i = 0; i < w * h; i++) {
      if (!mask[i]) continue;
      gray[i] = 255 - gray[i];
      data[i * 4] = 255 - data[i * 4]; data[i * 4 + 1] = 255 - data[i * 4 + 1]; data[i * 4 + 2] = 255 - data[i * 4 + 2];
    }
  }
  // Si la forma es más grande que el bocadillo, solo su interior: fuera la trama, el contorno y el dibujo.
  const inner = bubbleInterior(gray, mask, w, h);
  if (inner) for (let i = 0; i < w * h; i++) {
    if (!mask[i] || inner[i]) continue;
    mask[i] = 0; gray[i] = 255;
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = 255;
  }
  return { rgba: { width: w, height: h, data } as Rgba, gray: { width: w, height: h, data: gray }, mask };
}

/** ¿Es lo oscuro (por debajo del umbral de Otsu) la mayor parte de lo que hay dentro de la forma? */
export function lightOnDark(gray: Uint8Array, mask: Uint8Array): boolean {
  const inside = gray.filter((_, i) => mask[i]);
  if (inside.length < 64) return false;
  // Como en textLines: el umbral de Otsu, entre 60 y 200 (con solo dos tonos, Otsu da el más oscuro).
  const t = Math.min(200, Math.max(60, otsu(inside)));
  let dark = 0;
  for (const v of inside) if (v < t) dark++;
  return dark > inside.length * 0.55;
}

/**
 * Interior del bocadillo: la zona clara más grande dentro de la forma, más lo que encierra (las
 * letras). Así, aunque la forma dibujada sea más grande que el bocadillo, la trama, el contorno y el
 * dibujo de alrededor no se mezclan con las líneas. Si no hay una zona clara dominante (texto sobre el
 * dibujo) o no cambia casi nada, undefined: se usa la forma tal cual.
 */
export function bubbleInterior(gray: Uint8Array, mask: Uint8Array, w: number, h: number): Uint8Array | undefined {
  const area = mask.reduce((n, v) => n + v, 0);
  if (area < 400) return undefined;
  const t = Math.min(200, Math.max(60, otsu(gray)));
  // Zonas claras (4 vecinos) dentro de la forma: la de más blanco macizo (claro con todos sus vecinos
  // claros). Así gana el interior del bocadillo y no la trama, cuyo blanco entre puntos, aunque ocupe
  // más, toca siempre algún punto.
  const bright = (i: number) => mask[i] && gray[i] >= t;
  const label = new Int32Array(w * h).fill(-1);
  const q = new Int32Array(w * h);
  let best = -1, bestSolid = 0, bestN = 0;
  for (let s = 0, id = 0; s < w * h; s++) {
    if (!bright(s) || label[s] >= 0) continue;
    let head = 0, tail = 0, solid = 0;
    q[tail++] = s; label[s] = id;
    while (head < tail) {
      const i = q[head++], x = i % w, y = (i / w) | 0;
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && bright(i - 1) && bright(i + 1) && bright(i - w) && bright(i + w)
        && bright(i - w - 1) && bright(i - w + 1) && bright(i + w - 1) && bright(i + w + 1)) solid++;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= w * h || label[j] >= 0 || !bright(j)) continue;
        label[j] = id; q[tail++] = j;
      }
    }
    if (solid > bestSolid) { bestSolid = solid; bestN = tail; best = id; }
    id++;
  }
  if (best < 0 || bestN < area * 0.25) return undefined;
  // Lo que no es esa zona y se alcanza desde fuera (el borde del recorte o fuera de la forma) queda
  // fuera; lo que encierra (letras, huecos de las letras) queda dentro.
  const out = new Uint8Array(w * h);
  let head = 0, tail = 0;
  const push = (i: number) => { if (!out[i] && label[i] !== best) { out[i] = 1; q[tail++] = i; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  for (let i = 0; i < w * h; i++) if (!mask[i]) push(i);
  while (head < tail) {
    const i = q[head++], x = i % w;
    for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < w * h) push(j);
  }
  // Lo encerrado son las letras (con sus huecos)… y a veces trama o contorno que el blanco de fuera
  // rodea por un hueco del contorno. Las piezas mucho más altas que una letra se quitan.
  const piece = new Int32Array(w * h).fill(-1);
  const pieces: { y0: number; y1: number }[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || out[s] || label[s] === best || piece[s] >= 0) continue;
    const id = pieces.length, p = { y0: h, y1: 0 };
    head = 0; tail = 0; q[tail++] = s; piece[s] = id;
    while (head < tail) {
      const i = q[head++], x = i % w, y = (i / w) | 0;
      if (y < p.y0) p.y0 = y;
      if (y > p.y1) p.y1 = y;
      for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
        if (j < 0 || j >= w * h || piece[j] >= 0 || !mask[j] || out[j] || label[j] === best) continue;
        piece[j] = id; q[tail++] = j;
      }
    }
    pieces.push(p);
  }
  const heights = pieces.map((p) => p.y1 - p.y0 + 1).filter((v) => v >= 4).sort((a, b) => a - b);
  const tall = heights.length >= 3 ? heights[heights.length >> 1] * 2.5 : Infinity;
  const inner = new Uint8Array(w * h);
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || out[i]) continue;
    if (piece[i] >= 0 && pieces[piece[i]].y1 - pieces[piece[i]].y0 + 1 > tall) continue;
    inner[i] = 1; n++;
  }
  return n < area * 0.97 ? inner : undefined;
}

/** Tensor de una línea para PP-OCRv5: alto 48, ancho proporcional, BGR normalizado a [-1, 1]. */
export function lineTensor(img: Rgba, x0: number, y0: number, w: number, h: number): { data: Float32Array; width: number } {
  const H = 48, W = Math.max(16, Math.min(3200, Math.ceil((w / h) * H)));
  const t = new Float32Array(3 * H * W);
  // Muestreo por área (promedio de los píxeles que caen en cada uno), que al reducir no pierde trazos.
  for (let y = 0; y < H; y++) {
    const sy0 = y0 + (y * h) / H, sy1 = y0 + ((y + 1) * h) / H;
    for (let x = 0; x < W; x++) {
      const sx0 = x0 + (x * w) / W, sx1 = x0 + ((x + 1) * w) / W;
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = Math.floor(sy0); yy < Math.max(Math.floor(sy0) + 1, Math.ceil(sy1)); yy++) {
        for (let xx = Math.floor(sx0); xx < Math.max(Math.floor(sx0) + 1, Math.ceil(sx1)); xx++) {
          const cx = Math.min(img.width - 1, Math.max(0, xx)), cy = Math.min(img.height - 1, Math.max(0, yy));
          const i = (cy * img.width + cx) * 4;
          r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; n++;
        }
      }
      const o = y * W + x;
      t[o] = b / n / 127.5 - 1;
      t[H * W + o] = g / n / 127.5 - 1;
      t[2 * H * W + o] = r / n / 127.5 - 1;
    }
  }
  return { data: t, width: W };
}

/**
 * El rotulado de cómic suele ir todo en mayúsculas, pero el modelo a veces lee alguna en minúscula
 * («El INCREÍBLE»): si casi todo está en mayúsculas, todo.
 */
export function normalizeCase(text: string, lang?: string): string {
  const letters = [...text].filter((c) => c.toLowerCase() !== c.toUpperCase());
  const upper = letters.filter((c) => c === c.toUpperCase()).length;
  return letters.length >= 4 && upper / letters.length >= 0.7 ? text.toLocaleUpperCase(lang) : text;
}

export interface ReadResult { text: string; confidence: number }
/** Ejecuta el modelo sobre el tensor de una línea (o de un trozo). */
export type LineReader = (tensor: { data: Float32Array; width: number }) => Promise<ReadResult>;

/** Recorte de una zona de la página. */
export function cropOf(page: Rgba, box: { x: number; y: number; w: number; h: number }): Rgba {
  const data = new Uint8ClampedArray(box.w * box.h * 4);
  for (let y = 0; y < box.h; y++) {
    const from = ((box.y + y) * page.width + box.x) * 4;
    data.set(page.data.subarray(from, from + box.w * 4), y * box.w * 4);
  }
  return { width: box.w, height: box.h, data };
}

/**
 * Lee el texto de una región de la página: busca sus líneas, las parte por los signos que se
 * reconocen por su forma (¡ ¿ y el guion final), lee cada trozo con el modelo y une el texto.
 * La misma función sirve en el navegador y en Node: solo cambia cómo se ejecuta el modelo.
 */
export async function readRegion(page: Rgba, shape: Shape, read: LineReader, lang?: string): Promise<ReadResult> {
  const r = await readShape(page, shape, read, lang);
  if (r.text) return r;
  // Una región ajustada al texto (una cartela o una línea suelta, de unos pocos píxeles de alto) deja las
  // letras tocando su borde, y eso se toma por el contorno del bocadillo: se descartaban todas. Si no se
  // lee nada, se prueba otra vez con un margen alrededor.
  const box = shapeBox(shape, page.width, page.height);
  if (box.w < 4 || box.h < 4) return r;
  const pad = Math.max(4, Math.round(Math.min(box.w, box.h) * 0.3));
  const x0 = Math.max(0, box.x - pad), y0 = Math.max(0, box.y - pad), x1 = Math.min(page.width, box.x + box.w + pad), y1 = Math.min(page.height, box.y + box.h + pad);
  return readShape(page, { type: 'rect', x: x0 / page.width, y: y0 / page.height, w: (x1 - x0) / page.width, h: (y1 - y0) / page.height }, read, lang);
}

async function readShape(page: Rgba, shape: Shape, read: LineReader, lang?: string): Promise<ReadResult> {
  const box = shapeBox(shape, page.width, page.height);
  if (box.w < 4 || box.h < 4) return { text: '', confidence: 0 };
  const region = prepareRegion(cropOf(page, box), box, shape, page.width, page.height);
  const lines = textLines(region.gray, region.mask);
  const flat = await readLines(region, lines, read, lang);
  if (flat.text) return flat;
  // Letras en diagonal o en vertical (onomatopeyas): cada una sale como una «línea» suelta y el modelo,
  // que lee en horizontal, no las entiende. Se mira hacia dónde van y se endereza la región (también
  // girada media vuelta, por si iba hacia arriba), solo si en horizontal no se lee nada, y se acepta
  // solo una lectura clara (tres letras o más, con seguridad): girar el dibujo también «lee» cosas.
  const angle = textAngle(lines);
  if (angle === undefined) return flat;
  let best = flat;
  for (const turn of [-angle, Math.PI - angle]) {
    const r = rotateRegion(region, turn);
    const res = await readLines(r, textLines(r.gray, r.mask), read, lang);
    if ((res.text.match(/\p{L}/gu) ?? []).length >= 3 && res.confidence >= 0.7 && res.confidence > best.confidence) best = res;
  }
  return best;
}

/**
 * Hacia dónde van las letras: el eje principal de sus centros, si forman una fila clara (alargada) y
 * no horizontal. En radianes, o undefined si van en horizontal o no hay bastantes.
 */
export function textAngle(lines: ReturnType<typeof textLines>): number | undefined {
  const pts = lines.flatMap((l) => l.blobs.map((b) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2] as const));
  if (pts.length < 3) return undefined;
  const mx = pts.reduce((s, p) => s + p[0], 0) / pts.length, my = pts.reduce((s, p) => s + p[1], 0) / pts.length;
  let sxx = 0, syy = 0, sxy = 0;
  for (const [x, y] of pts) { sxx += (x - mx) ** 2; syy += (y - my) ** 2; sxy += (x - mx) * (y - my); }
  const angle = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  // Alargada: la varianza a lo largo del eje, varias veces la de través.
  const tr = sxx + syy, det = sxx * syy - sxy * sxy, l1 = tr / 2 + Math.sqrt(Math.max(0, (tr * tr) / 4 - det)), l2 = tr / 2 - Math.sqrt(Math.max(0, (tr * tr) / 4 - det));
  if (l1 < l2 * 4 || Math.abs(angle) < (20 * Math.PI) / 180) return undefined;
  return angle;
}

/** La región girada (en radianes, alrededor de su centro), en un lienzo blanco que la contiene entera. */
function rotateRegion(r: ReturnType<typeof prepareRegion>, angle: number): ReturnType<typeof prepareRegion> {
  const { width: w, height: h } = r.rgba;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const W = Math.ceil(Math.abs(w * cos) + Math.abs(h * sin)), H = Math.ceil(Math.abs(w * sin) + Math.abs(h * cos));
  const data = new Uint8Array(W * H * 4).fill(255), gray = new Uint8Array(W * H).fill(255), mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    // Del punto del lienzo nuevo al de la región (giro inverso).
    const dx = x - W / 2, dy = y - H / 2;
    const sx = Math.round(dx * cos + dy * sin + w / 2), sy = Math.round(-dx * sin + dy * cos + h / 2);
    if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
    const i = sy * w + sx, o = y * W + x;
    if (!r.mask[i]) continue;
    mask[o] = 1; gray[o] = r.gray.data[i];
    data[o * 4] = r.rgba.data[i * 4]; data[o * 4 + 1] = r.rgba.data[i * 4 + 1]; data[o * 4 + 2] = r.rgba.data[i * 4 + 2];
  }
  return { rgba: { width: W, height: H, data }, gray: { width: W, height: H, data: gray }, mask };
}

/** El texto de las líneas de una región preparada, con las reglas del idioma y los filtros contra el dibujo. */
async function readLines(region: ReturnType<typeof prepareRegion>, lines: ReturnType<typeof textLines>, read: LineReader, lang?: string): Promise<ReadResult> {
  const spanish = usesInvertedMarks(lang);
  const H = letterHeight(lines);
  // Los signos vistos por su forma se anotan con un marcador y se deciden al final (¡ o ¿) por el
  // signo de cierre que viene después.
  const MARK = '\u0001';
  const guesses: ('¡' | '¿')[] = [];
  const out: { text: string; confidence: number; hyphen: boolean }[] = [];
  for (const line of lines) {
    const parts = lineParts(line, H, spanish);
    let text = '', conf = 0, chars = 0;
    for (const seg of parts.segments) {
      if (seg.kind === 'mark') { text += (text && !text.endsWith(' ') ? ' ' : '') + MARK; guesses.push(seg.guess); continue; }
      const r = await read(lineTensor(region.rgba, seg.x0, line.y0, seg.x1 - seg.x0 + 1, line.y1 - line.y0 + 1));
      const t = r.text.trim();
      if (!t) continue;
      text += (text && !text.endsWith(MARK) ? ' ' : '') + t;
      conf += r.confidence * t.length; chars += t.length;
    }
    const r = { text, confidence: chars ? conf / chars : text.includes(MARK) ? 1 : 0 };
    if (keepLine({ text: text.replaceAll(MARK, '¡'), confidence: r.confidence })) out.push({ ...r, hyphen: parts.hyphen });
  }
  let text = joinLines(out);
  let k = 0;
  text = text.replace(new RegExp(MARK, 'g'), (_, at: number) => {
    const close = /[!?]/.exec(text.slice(at))?.[0];
    const g = guesses[k++] ?? '¡';
    return close === '!' ? '¡' : close === '?' ? '¿' : g;
  });
  let confidence = out.length ? out.reduce((a, r) => a + r.confidence * r.text.length, 0) / Math.max(1, out.reduce((a, r) => a + r.text.length, 0)) : 0;
  // Reglas del español: letras, acentos y signos permitidos (spanish.ts).
  if (isSpanish(lang)) text = cleanSpanish(text).text;
  if (spanish) {
    // Antes de pasar a mayúsculas: una «i» minúscula al principio de una frase es «¡» mal leído.
    const fixed = fixInvertedMarks(text);
    // Un signo añadido por ortografía y no visto en la imagen: mejor que alguien lo revise.
    if (fixed.changed) { text = fixed.text; confidence = Math.min(confidence, 0.79); }
  }
  text = normalizeCase(text, lang);
  // Sin texto de verdad (dibujo marcado como bocadillo por error): sin ninguna palabra de dos letras,
  // signos sueltos o algo corto leído con poca seguridad.
  const alnum = (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
  // Un número suelto (página, contador) leído con mucha seguridad sí vale.
  const number = /^\p{N}{1,4}$/u.test(text.trim()) && /[1-9]/.test(text) && confidence >= 0.95;
  if ((!/\p{L}{2,}/u.test(text) && !number) || alnum < 2 || (alnum < 4 && confidence < 0.75) || (alnum < 8 && confidence < 0.5)) return { text: '', confidence: 0 };
  return { text, confidence };
}
