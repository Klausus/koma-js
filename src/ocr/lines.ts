// Líneas de texto dentro de una región (bocadillo, cartela): el modelo de reconocimiento lee una
// línea cada vez. La región llega ya recortada y con lo de fuera de su forma en blanco.
//
// Se separa la tinta del papel (umbral de Otsu), se buscan las manchas (letras), se descartan las
// que tocan el borde (restos del contorno del bocadillo) y se agrupan por altura en líneas. Las
// manchas pequeñas (acentos, puntos de ¡ ¿ i) se unen a la línea que tienen debajo o encima.

export interface Gray { width: number; height: number; data: Uint8Array }
export interface Box { x0: number; y0: number; x1: number; y1: number }
/** Una línea: su caja (con margen) y las manchas de tinta que la forman. */
export interface LineBox extends Box { blobs: Box[] }

/** Umbral de Otsu sobre el histograma de grises. */
export function otsu(data: Uint8Array): number {
  const hist = new Float64Array(256);
  for (const v of data) hist[v]++;
  const total = data.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = 0, t = 128;
  for (let i = 0; i < 256; i++) {
    wB += hist[i];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += i * hist[i];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; t = i; }
  }
  return t;
}

interface Blob extends Box { n: number }
interface Line extends Box { blobs: Blob[] }

/**
 * `mask` (1 = dentro de la forma de la región) permite quitar lo que toca el contorno sin encoger la
 * forma: así no se pierden las líneas que están cerca del borde.
 */
export function textLines(g: Gray, mask?: Uint8Array): LineBox[] {
  const { width: w, height: h, data } = g;
  const edge = (i: number) => {
    if (!mask) return false;
    const x = i % w, y = (i / w) | 0;
    return (x > 0 && !mask[i - 1]) || (x < w - 1 && !mask[i + 1]) || (y > 0 && !mask[i - w]) || (y < h - 1 && !mask[i + w]);
  };
  if (w < 4 || h < 4) return [];
  const t = Math.min(200, Math.max(60, otsu(data)));
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (data[i] < t) ink[i] = 1;

  // Manchas (8 vecinos).
  const seen = new Uint8Array(w * h);
  const q = new Int32Array(w * h);
  const blobs: Blob[] = [];
  for (let s = 0; s < w * h; s++) {
    if (!ink[s] || seen[s]) continue;
    let head = 0, tail = 0;
    const b: Blob = { x0: w, y0: h, x1: 0, y1: 0, n: 0 };
    let onEdge = false;
    q[tail++] = s; seen[s] = 1;
    while (head < tail) {
      const i = q[head++], x = i % w, y = (i / w) | 0;
      b.n++;
      if (!onEdge && edge(i)) onEdge = true;
      if (x < b.x0) b.x0 = x; if (x > b.x1) b.x1 = x; if (y < b.y0) b.y0 = y; if (y > b.y1) b.y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const j = yy * w + xx;
        if (ink[j] && !seen[j]) { seen[j] = 1; q[tail++] = j; }
      }
    }
    // Lo que toca el borde es el contorno del bocadillo; lo enorme, dibujo.
    const touches = onEdge || b.x0 === 0 || b.y0 === 0 || b.x1 === w - 1 || b.y1 === h - 1;
    const bh = b.y1 - b.y0 + 1, bw = b.x1 - b.x0 + 1;
    if (touches || bh > h * 0.5 || bw > w * 0.9 || b.n < 2) continue;
    blobs.push(b);
  }
  if (!blobs.length) return [];
  // Altura de letra: mediana ponderada por la tinta de cada mancha. Así cientos de puntos de una trama
  // (poca tinta cada uno) no la hunden por debajo de la de las letras.
  const hs = blobs.filter((b) => b.n >= 4 && b.y1 - b.y0 >= 2).map((b) => ({ h: b.y1 - b.y0 + 1, n: b.n })).sort((a, b) => a.h - b.h);
  if (!hs.length) return [];
  const half = hs.reduce((t, b) => t + b.n, 0) / 2;
  let acc = 0;
  const med = hs.find((b) => (acc += b.n) >= half)!.h;
  // Mucho más altas que una letra: dibujo, contorno o trama cuyos puntos se tocan.
  const big = blobs.filter((b) => b.y1 - b.y0 + 1 >= med * 0.45 && b.y1 - b.y0 + 1 <= med * 2.2);
  // Acentos y puntos. Las motas en racimo (más de 4 a menos de una letra) son trama, no signos: unos
  // puntos suspensivos tienen dos vecinos; la trama, decenas.
  const tiny = blobs.filter((b) => b.y1 - b.y0 + 1 < med * 0.45);
  const center = (b: Blob) => [(b.x0 + b.x1) / 2, (b.y0 + b.y1) / 2];
  const small = tiny.filter((b) => {
    const [cx, cy] = center(b);
    let near = 0;
    for (const o of tiny) { if (o === b) continue; const [ox, oy] = center(o); if (Math.abs(ox - cx) < med && Math.abs(oy - cy) < med && ++near > 4) return false; }
    return true;
  });

  // Líneas: manchas que se solapan en vertical.
  big.sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const lines: Line[] = [];
  const grow = (l: Line, b: Blob) => { l.x0 = Math.min(l.x0, b.x0); l.x1 = Math.max(l.x1, b.x1); l.y0 = Math.min(l.y0, b.y0); l.y1 = Math.max(l.y1, b.y1); l.blobs.push(b); };
  // Un trozo mucho más alto que una letra (contorno, dibujo) va aparte: ni se une a una línea ni las
  // líneas se unen a él (y luego se descarta por alto).
  const tallBlob = (b: Blob) => b.y1 - b.y0 + 1 > med * 1.6;
  const tallLines = new Set<Line>();
  for (const b of big) {
    const bh = b.y1 - b.y0 + 1;
    const line = tallBlob(b) ? undefined : lines.find((l) => {
      if (tallLines.has(l)) return false;
      const ov = Math.min(l.y1, b.y1) - Math.max(l.y0, b.y0) + 1;
      return ov >= Math.min(bh, l.y1 - l.y0 + 1) * 0.4;
    });
    if (line) grow(line, b);
    else {
      const l = { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, blobs: [b] };
      lines.push(l);
      if (tallBlob(b)) tallLines.add(l);
    }
  }
  // Una línea se parte donde hay un hueco mucho mayor que el de entre palabras: un trozo de dibujo o
  // de contorno apartado del texto no se lee junto con él.
  for (let k = 0; k < lines.length; k++) {
    const l = lines[k];
    const bs = [...l.blobs].sort((a, b) => a.x0 - b.x0);
    let reach = bs[0].x1;
    const cut = bs.findIndex((b, i) => { if (i === 0) return false; const gap = b.x0 - reach; reach = Math.max(reach, b.x1); return gap > med * 1.5; });
    if (cut <= 0) continue;
    const box = (part: Blob[]): Line => ({ x0: Math.min(...part.map((b) => b.x0)), y0: Math.min(...part.map((b) => b.y0)), x1: Math.max(...part.map((b) => b.x1)), y1: Math.max(...part.map((b) => b.y1)), blobs: part });
    lines.splice(k, 1, box(bs.slice(0, cut)), box(bs.slice(cut)));
  }
  // Acentos y puntos: a la línea más cercana en vertical, si está cerca. En vertical se mide con la
  // línea tal como era (si no, una trama de puntos se encadena hacia abajo); en horizontal, con lo ya
  // añadido (los puntos suspensivos se encadenan uno tras otro, de izquierda a derecha).
  const ys = lines.map((l) => ({ y0: l.y0, y1: l.y1 }));
  for (const s of [...small].sort((a, b) => a.x0 - b.x0)) {
    const cy = (s.y0 + s.y1) / 2, cx = (s.x0 + s.x1) / 2;
    let best = -1, bd = Infinity;
    lines.forEach((l, k) => {
      if (tallLines.has(l) || cx < l.x0 - med || cx > l.x1 + med) return;
      const d = cy < ys[k].y0 ? ys[k].y0 - cy : cy > ys[k].y1 ? cy - ys[k].y1 : 0;
      if (d < bd) { bd = d; best = k; }
    });
    if (best >= 0 && bd <= med * 0.8) grow(lines[best], s);
  }
  // Las «líneas» mucho más bajas o más altas que las de texto son trazos sueltos del dibujo.
  const lh = lines.map((l) => l.y1 - l.y0 + 1).sort((a, b) => a - b);
  const medLine = lh[lh.length >> 1];
  // Orden de lectura: por filas y, en cada fila, de izquierda a derecha. Una línea partida por un hueco
  // ancho (unos puntos suspensivos entre dos palabras) deja dos trozos a la misma altura, y el de la
  // derecha puede empezar un píxel más arriba: ordenar solo por arriba los cruzaba.
  const kept = lines.filter((l) => l.y1 - l.y0 + 1 >= medLine * 0.55 && l.y1 - l.y0 + 1 <= medLine * 1.8)
    .sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const rows: Line[][] = [];
  for (const l of kept) {
    const row = rows.at(-1);
    const sameRow = row?.some((o) => Math.min(o.y1, l.y1) - Math.max(o.y0, l.y0) + 1 >= Math.min(o.y1 - o.y0, l.y1 - l.y0) * 0.5);
    if (row && sameRow) row.push(l); else rows.push([l]);
  }
  // Margen alrededor de cada línea, como en los datos con los que se entrenó el modelo.
  return rows.flatMap((r) => r.sort((a, b) => a.x0 - b.x0))
    .map((l) => {
      const lh = l.y1 - l.y0 + 1;
      return {
        x0: Math.max(0, Math.round(l.x0 - lh * 0.3)), x1: Math.min(w - 1, Math.round(l.x1 + lh * 0.3)),
        y0: Math.max(0, Math.round(l.y0 - lh * 0.15)), y1: Math.min(h - 1, Math.round(l.y1 + lh * 0.15)),
        blobs: l.blobs.sort((a, b) => a.x0 - b.x0).map(({ x0, y0, x1, y1 }) => ({ x0, y0, x1, y1 })),
      };
    });
}

/**
 * Une las líneas en un texto: los guiones de final de línea (palabras partidas, muy comunes en el
 * rotulado de cómic) se quitan; lo demás se une con un espacio.
 */
export function joinLines(lines: (string | { text: string; hyphen?: boolean })[]): string {
  let out = '', glue = false;
  for (const item of lines) {
    const l = (typeof item === 'string' ? item : item.text).trim();
    const hyphen = typeof item !== 'string' && !!item.hyphen;
    if (!l) continue;
    if (!out) out = l;
    else if (glue && /^\p{L}/u.test(l)) out += l;
    else if (/\p{L}[-‐]$/u.test(out) && /^\p{L}/u.test(l)) out = out.slice(0, -1) + l;
    else out += ` ${l}`;
    // Guion de final de línea visto en la imagen: si acaba en letra, la palabra sigue en la línea
    // siguiente; si no (diálogo: «¿VERDAD?-»), el guion se queda.
    glue = false;
    if (hyphen) { if (/\p{L}$/u.test(out)) glue = true; else out += '-'; }
  }
  return out
    .replace(/\s+([,.;:!?…»)])/g, '$1').replace(/([¡¿«(])\s+/g, '$1')
    // La O y el 0 se confunden: entre cifras, es un cero.
    .replace(/(?<=\d)[Oo]|[Oo](?=\d)/g, '0');
}

/** Quita lo que no es texto: «líneas» de uno o dos caracteres leídas con poca seguridad (dibujo). */
export function keepLine(r: { text: string; confidence: number }): boolean {
  const t = r.text.trim();
  return !!t && !(t.length <= 2 && r.confidence < 0.75);
}

/** Descodificación CTC voraz: el índice más probable en cada paso, sin repetidos ni el vacío (0). */
export function ctcDecode(probs: Float32Array, steps: number, classes: number, chars: string[]): { text: string; confidence: number } {
  let text = '', prev = -1, conf = 0, n = 0;
  for (let t = 0; t < steps; t++) {
    let best = 0, bp = -Infinity;
    const o = t * classes;
    for (let c = 0; c < classes; c++) if (probs[o + c] > bp) { bp = probs[o + c]; best = c; }
    if (best !== 0 && best !== prev) { text += chars[best - 1] ?? ''; conf += bp; n++; }
    prev = best;
  }
  return { text, confidence: n ? conf / n : 0 };
}

/** Un trozo de línea: texto que lee el modelo, o un signo de apertura que se reconoce por su forma. */
export type Segment = { kind: 'text'; x0: number; x1: number } | { kind: 'mark'; guess: '¡' | '¿' };
export interface LineParts { segments: Segment[]; /** Termina en guion (palabra partida). */ hyphen: boolean }

/** Altura de las letras de una región (mediana de las manchas grandes de todas sus líneas). */
export function letterHeight(lines: LineBox[]): number {
  const hs = lines.flatMap((l) => l.blobs.map((b) => b.y1 - b.y0 + 1)).sort((a, b) => a - b);
  if (!hs.length) return 1;
  const tall = hs.filter((h) => h >= hs[hs.length - 1] * 0.5);
  return tall[tall.length >> 1];
}

/**
 * Parte una línea por su forma. «¡» y «¿» son un punto pequeño arriba y un trazo que empieza más
 * abajo, dentro de la altura de las mayúsculas (al revés que «!» y «?», y por debajo del acento de
 * «Í» o la virgulilla de «Ñ», que quedan por encima); en cursiva el punto se desplaza a un lado. El
 * modelo los confunde con «i», «I» o «L». Si es «¡» o «¿» lo decide luego el signo de cierre. El guion
 * de final de línea es una raya corta, horizontal y a media altura.
 * `H`: altura de las letras de la región. `marks`: buscar signos invertidos (idiomas que los usan).
 */
export function lineParts(line: LineBox, H: number, marks: boolean): LineParts {
  const blobs = line.blobs.map((b) => ({ ...b, h: b.y1 - b.y0 + 1, w: b.x1 - b.x0 + 1 })).sort((a, b) => a.x0 - b.x0);
  const main = blobs.filter((b) => b.h >= H * 0.75 && b.h <= H * 1.4);
  const med = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const capTop = main.length ? med(main.map((b) => b.y0)) : line.y0 + (line.y1 - line.y0 + 1 - H) / 2;
  const rel = (y: number) => (y - capTop) / H;
  // ¿Texto en mayúsculas? (pocas letras que empiecen por debajo de la línea de las mayúsculas)
  const caps = main.filter((b) => rel(b.y0) > 0.25).length <= main.length * 0.2;

  /** ¿Son `dot` y `stem` un signo invertido? */
  const inverted = (dot: (typeof blobs)[number], stem: (typeof blobs)[number]) =>
    dot.h <= H * 0.4 && dot.w <= H * 0.6 && rel(dot.y0) >= -0.2 && rel(dot.y1) <= 0.5
    && stem.h >= H * 0.35 && rel(stem.y0) >= 0.2 && rel(stem.y1) >= 0.7
    && (dot.x0 + dot.x1) / 2 >= stem.x0 - H * 0.3 && (dot.x0 + dot.x1) / 2 <= stem.x1 + H * 0.4;

  const segments: Segment[] = [];
  const pad = Math.round(H * 0.3);
  let run: typeof blobs = [];
  let left = line.x0;
  const flush = (limitR: number) => {
    if (!run.length) return;
    const x0 = Math.min(...run.map((b) => b.x0)), x1 = Math.max(...run.map((b) => b.x1));
    // El margen no entra en el signo de al lado, pero el recorte nunca corta una letra (en cursiva
    // el punto del signo se monta sobre la letra siguiente).
    segments.push({ kind: 'text', x0: Math.min(x0, Math.max(left, x0 - pad)), x1: Math.max(x1, Math.min(limitR, x1 + pad)) });
    run = [];
  };
  // Guion final: la última mancha, sola, corta, horizontal y a media altura, tras otra cosa.
  const last = blobs[blobs.length - 1];
  const hyphen = blobs.length > 1 && last.w >= last.h * 1.8 && last.w >= H * 0.25 && last.h <= H * 0.35
    && rel((last.y0 + last.y1) / 2) >= 0.3 && rel((last.y0 + last.y1) / 2) <= 0.75;
  const body = hyphen ? blobs.slice(0, -1) : blobs;
  for (let i = 0; i < body.length; i++) {
    const b = body[i];
    // El punto y el trazo, en cualquier orden de izquierda a derecha (en cursiva, el punto va detrás).
    // Y siempre al principio de una palabra: con hueco delante (una «Í» va pegada a su palabra).
    const wordStart = i === 0 || b.x0 - Math.max(...body.slice(0, i).map((p) => p.x1)) >= H * 0.3;
    const pair = marks && caps && wordStart ? [body[i + 1]].filter(Boolean).find((n) => inverted(b, n) || inverted(n, b)) : undefined;
    if (pair) {
      const stem = inverted(b, pair) ? pair : b;
      flush(Math.min(b.x0, pair.x0) - 1);
      segments.push({ kind: 'mark', guess: stem.w / stem.h <= 0.7 ? '¡' : '¿' });
      left = Math.max(b.x1, pair.x1) + 1;
      i++;
      continue;
    }
    run.push(b);
  }
  flush(hyphen ? last.x0 - 1 : line.x1);
  return { segments, hyphen };
}
