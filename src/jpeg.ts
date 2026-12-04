// Codificador JPEG propio (baseline, en JavaScript puro): YCbCr con submuestreo del color (4:2:0 por
// defecto, como libjpeg y los navegadores), tablas de cuantización de calidad IJG o las de otro JPEG
// (para recomprimir un trozo de una imagen sin cambiar su calidad) y tablas de Huffman optimizadas para
// cada imagen. Y `jpegInfo`, que lee de un JPEG su tamaño, sus tablas, su submuestreo y su calidad
// estimada. jpeg-js codifica sin submuestreo y con las tablas de Huffman estándar: a igual calidad, un
// 20 % más.
import type { Pixels } from './pixels.ts';

/** Posición natural (fila × 8 + columna) del coeficiente i-ésimo en zigzag. */
const ZIGZAG = Uint8Array.from([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

/** Tablas de cuantización de referencia (JPEG, anexo K), en orden natural. */
const STD_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const STD_CHROMA = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  ...new Array(32).fill(99),
];

/** Tabla de cuantización para una calidad (1–100), con la escala de libjpeg (IJG). */
export function jpegQualityTable(quality: number, chroma = false): number[] {
  const q = Math.min(100, Math.max(1, Math.round(quality)));
  const scale = q < 50 ? 5000 / q : 200 - 2 * q;
  return (chroma ? STD_CHROMA : STD_LUMA).map((v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
}

export interface JpegInfo {
  width: number;
  height: number;
  /** 1 (gris) o 3 (color). */
  components: number;
  /** Submuestreo del color: muestras de luminancia por cada una de color, en horizontal y vertical ([2, 2] = 4:2:0). */
  sampling: [number, number];
  progressive: boolean;
  /** Tablas de cuantización de la luminancia y del color, en orden natural. */
  luma?: number[];
  chroma?: number[];
  /** Calidad IJG (1–100) cuyas tablas más se parecen a las de la imagen. */
  quality?: number;
}

/** Lee la cabecera de un JPEG (hasta el primer escaneo): tamaño, componentes, submuestreo, tablas y calidad. */
export function jpegInfo(b: Uint8Array): JpegInfo | undefined {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return undefined;
  const tables: number[][] = [];
  let frame: { width: number; height: number; progressive: boolean; comps: { h: number; v: number; tq: number }[] } | undefined;
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xff) break;
    const m = b[o + 1];
    if (m === 0xff) { o++; continue; }
    if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) { o += 2; continue; }
    if (m === 0xd9 || m === 0xda) break;
    const end = o + 2 + ((b[o + 2] << 8) | b[o + 3]);
    if (end > b.length) break;
    if (m === 0xdb) {
      for (let p = o + 4; p + 65 <= end;) {
        const wide = b[p] >> 4, id = b[p] & 15;
        p++;
        const t = new Array<number>(64);
        for (let i = 0; i < 64; i++) { t[ZIGZAG[i]] = wide ? (b[p] << 8) | b[p + 1] : b[p]; p += wide ? 2 : 1; }
        tables[id] = t;
      }
    } else if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      const n = b[o + 9];
      frame = {
        height: (b[o + 5] << 8) | b[o + 6], width: (b[o + 7] << 8) | b[o + 8], progressive: m === 0xc2 || m === 0xc6 || m === 0xca || m === 0xce,
        comps: Array.from({ length: n }, (_, i) => ({ h: b[o + 11 + i * 3] >> 4, v: b[o + 11 + i * 3] & 15, tq: b[o + 12 + i * 3] })),
      };
    }
    o = end;
  }
  if (!frame?.comps.length) return undefined;
  const [y, c] = frame.comps;
  const luma = tables[y.tq], chroma = c ? tables[c.tq] : undefined;
  const sampling: [number, number] = c && c.h === 1 && c.v === 1 ? [y.h, y.v] : [1, 1];
  let quality: number | undefined;
  if (luma) {
    let best = Infinity;
    for (let q = 1; q <= 100; q++) {
      const t = jpegQualityTable(q);
      let d = 0;
      for (let i = 0; i < 64; i++) d += Math.abs(t[i] - luma[i]);
      if (d < best) { best = d; quality = q; }
    }
  }
  return {
    width: frame.width, height: frame.height, components: frame.comps.length, sampling, progressive: frame.progressive,
    ...(luma ? { luma } : {}), ...(chroma ? { chroma } : {}), ...(quality ? { quality } : {}),
  };
}

export interface JpegOptions {
  /** Calidad IJG (1–100; por defecto 90). No se usa para las tablas que se den en `luma` o `chroma`. */
  quality?: number;
  /** Tablas de cuantización propias (64 valores de 1 a 255, en orden natural), p. ej. las de `jpegInfo`. */
  luma?: number[];
  chroma?: number[];
  /** Submuestreo del color: [2, 2] = 4:2:0 (por defecto), [2, 1] = 4:2:2, [1, 1] = 4:4:4. */
  sampling?: [number, number];
  /** Solo luminancia (un componente). */
  gray?: boolean;
}

const AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.5411961, 0.275899379];

/** Divisores de la DCT flotante (AAN) ya escalados, en orden natural. */
function divisors(table: number[]) {
  const d = new Float32Array(64);
  for (let r = 0; r < 8; r++) for (let c = 0; c < 8; c++) d[r * 8 + c] = 1 / (table[r * 8 + c] * AAN[r] * AAN[c] * 8);
  return d;
}

/** DCT de un bloque (muestras centradas en 0) y cuantización; deja los coeficientes en zigzag en `out`. */
function fdctQuant(blk: Float32Array, div: Float32Array, out: Int16Array, off: number) {
  for (let i = 0; i < 64; i += 8) dct1(blk, i, 1);
  for (let i = 0; i < 8; i++) dct1(blk, i, 8);
  for (let i = 0; i < 64; i++) { const k = ZIGZAG[i]; out[off + i] = Math.round(blk[k] * div[k]); }
}
function dct1(d: Float32Array, o: number, s: number) {
  const d0 = d[o], d1 = d[o + s], d2 = d[o + 2 * s], d3 = d[o + 3 * s], d4 = d[o + 4 * s], d5 = d[o + 5 * s], d6 = d[o + 6 * s], d7 = d[o + 7 * s];
  const t0 = d0 + d7, t7 = d0 - d7, t1 = d1 + d6, t6 = d1 - d6, t2 = d2 + d5, t5 = d2 - d5, t3 = d3 + d4, t4 = d3 - d4;
  let t10 = t0 + t3, t11 = t1 + t2, t12 = t1 - t2;
  const t13 = t0 - t3;
  d[o] = t10 + t11;
  d[o + 4 * s] = t10 - t11;
  const z1 = (t12 + t13) * 0.707106781;
  d[o + 2 * s] = t13 + z1;
  d[o + 6 * s] = t13 - z1;
  t10 = t4 + t5; t11 = t5 + t6; t12 = t6 + t7;
  const z5 = (t10 - t12) * 0.382683433, z2 = 0.5411961 * t10 + z5, z4 = 1.306562965 * t12 + z5, z3 = t11 * 0.707106781;
  const z11 = t7 + z3, z13 = t7 - z3;
  d[o + 5 * s] = z13 + z2;
  d[o + 3 * s] = z13 - z2;
  d[o + s] = z11 + z4;
  d[o + 7 * s] = z11 - z4;
}

/** Tabla de Huffman óptima para unas frecuencias, con códigos de 16 bits como mucho (JPEG, anexo K.2). */
function huffman(freqIn: Int32Array) {
  const freq = Float64Array.from(freqIn);
  freq[256] = 1; // código reservado: así ningún código es todo unos
  const size = new Int32Array(257), others = new Int32Array(257).fill(-1);
  for (;;) {
    let c1 = -1, c2 = -1, v = Infinity;
    for (let i = 0; i <= 256; i++) if (freq[i] && freq[i] <= v) { v = freq[i]; c1 = i; }
    v = Infinity;
    for (let i = 0; i <= 256; i++) if (freq[i] && freq[i] <= v && i !== c1) { v = freq[i]; c2 = i; }
    if (c2 < 0) break;
    freq[c1] += freq[c2];
    freq[c2] = 0;
    size[c1]++;
    while (others[c1] >= 0) { c1 = others[c1]; size[c1]++; }
    others[c1] = c2;
    size[c2]++;
    while (others[c2] >= 0) { c2 = others[c2]; size[c2]++; }
  }
  const bits = new Int32Array(33);
  for (let i = 0; i <= 256; i++) if (size[i]) bits[size[i]]++;
  for (let i = 32; i > 16; i--) {
    while (bits[i] > 0) {
      let j = i - 2;
      while (bits[j] === 0) j--;
      bits[i] -= 2; bits[i - 1]++; bits[j + 1] += 2; bits[j]--;
    }
  }
  let i = 16;
  while (bits[i] === 0) i--;
  bits[i]--; // fuera el reservado
  const vals: number[] = [];
  for (let len = 1; len <= 32; len++) for (let s = 0; s < 256; s++) if (size[s] === len) vals.push(s);
  // Códigos canónicos a partir de las longitudes (ya limitadas a 16).
  const code = new Uint16Array(256), len = new Uint8Array(256);
  let k = 0, c = 0;
  for (let l = 1; l <= 16; l++) {
    for (let n = 0; n < bits[l]; n++) { code[vals[k]] = c++; len[vals[k]] = l; k++; }
    c <<= 1;
  }
  return { bits: Array.from(bits.subarray(1, 17)), vals: vals.slice(0, k), code, len };
}

class Out {
  buf: Uint8Array;
  n = 0;
  private acc = 0;
  private cnt = 0;
  constructor(size: number) { this.buf = new Uint8Array(Math.max(1024, size)); }
  byte(v: number) {
    if (this.n === this.buf.length) { const b = new Uint8Array(this.buf.length * 2); b.set(this.buf); this.buf = b; }
    this.buf[this.n++] = v;
  }
  bytes(a: ArrayLike<number>) { for (let i = 0; i < a.length; i++) this.byte(a[i]); }
  u16(v: number) { this.byte(v >> 8); this.byte(v & 255); }
  bits(code: number, len: number) {
    this.acc = (this.acc << len) | code;
    this.cnt += len;
    while (this.cnt >= 8) {
      const b = (this.acc >>> (this.cnt - 8)) & 255;
      this.byte(b);
      if (b === 255) this.byte(0);
      this.cnt -= 8;
      this.acc &= (1 << this.cnt) - 1;
    }
  }
  flush() { if (this.cnt) this.bits((1 << (8 - this.cnt)) - 1, 8 - this.cnt); }
}

const magnitude = (v: number) => (v === 0 ? 0 : 32 - Math.clz32(v < 0 ? -v : v));

/** Codifica una imagen RGBA como JPEG baseline. La transparencia se compone sobre blanco. */
export function encodeJpeg(px: Pixels, o: JpegOptions = {}): Uint8Array {
  const { width: W, height: H, data } = px;
  if (W < 1 || H < 1 || W > 65535 || H > 65535) throw new Error(`JPEG: tamaño no admitido (${W}×${H}).`);
  const gray = !!o.gray;
  const [sh, sv] = gray ? [1, 1] : (o.sampling ?? [2, 2]);
  if (![1, 2].includes(sh) || ![1, 2].includes(sv)) throw new Error('JPEG: submuestreo no admitido.');
  const quality = o.quality ?? 90;
  const clamp = (t: number[]) => t.map((v) => Math.min(255, Math.max(1, Math.round(v))));
  const qY = clamp(o.luma ?? jpegQualityTable(quality)), qC = clamp(o.chroma ?? jpegQualityTable(quality, true));
  const divY = divisors(qY), divC = divisors(qC);

  const mw = 8 * sh, mh = 8 * sv;
  const mcusX = Math.ceil(W / mw), mcusY = Math.ceil(H / mh);
  const perMcu = sh * sv + (gray ? 0 : 2);
  const coefs = new Int16Array(mcusX * mcusY * perMcu * 64);
  const blk = new Float32Array(64);
  const PW = mcusX * mw;
  // Una fila de MCU a la vez: luminancia y color (ya promediado) con los bordes repetidos.
  const Y = new Float32Array(PW * mh), Cb = new Float32Array((PW / sh) * 8), Cr = new Float32Array((PW / sh) * 8);
  let k = 0;
  for (let my = 0; my < mcusY; my++) {
    Cb.fill(0); Cr.fill(0);
    for (let y = 0; y < mh; y++) {
      const sy = Math.min(H - 1, my * mh + y);
      for (let x = 0; x < PW; x++) {
        const i = (sy * W + Math.min(W - 1, x)) * 4;
        const a = data[i + 3], wa = 255 - a;
        const r = a === 255 ? data[i] : (data[i] * a + 255 * wa) / 255;
        const g = a === 255 ? data[i + 1] : (data[i + 1] * a + 255 * wa) / 255;
        const b = a === 255 ? data[i + 2] : (data[i + 2] * a + 255 * wa) / 255;
        Y[y * PW + x] = 0.299 * r + 0.587 * g + 0.114 * b - 128;
        if (!gray) {
          const c = ((y / sv) | 0) * (PW / sh) + ((x / sh) | 0);
          Cb[c] += -0.168736 * r - 0.331264 * g + 0.5 * b;
          Cr[c] += 0.5 * r - 0.418688 * g - 0.081312 * b;
        }
      }
    }
    if (!gray) { const n = sh * sv; for (let i = 0; i < Cb.length; i++) { Cb[i] /= n; Cr[i] /= n; } }
    for (let mx = 0; mx < mcusX; mx++) {
      for (let by = 0; by < sv; by++) for (let bx = 0; bx < sh; bx++) {
        const x0 = mx * mw + bx * 8, y0 = by * 8;
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = Y[(y0 + y) * PW + x0 + x];
        fdctQuant(blk, divY, coefs, k); k += 64;
      }
      if (!gray) {
        const cw = PW / sh;
        for (const plane of [Cb, Cr]) {
          for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = plane[y * cw + mx * 8 + x];
          fdctQuant(blk, divC, coefs, k); k += 64;
        }
      }
    }
  }

  // Dos pasadas por los coeficientes: contar los símbolos (Huffman óptimo) y escribirlos.
  const tableOf = (b: number) => (b % perMcu < sh * sv ? 0 : 1);
  const compOf = (b: number) => { const j = b % perMcu; return j < sh * sv ? 0 : j - sh * sv + 1; };
  const walk = (dc: (t: number, sym: number, v: number, n: number) => void, ac: (t: number, sym: number, v: number, n: number) => void) => {
    const prev = [0, 0, 0];
    for (let b = 0, off = 0; off < coefs.length; b++, off += 64) {
      const t = tableOf(b), comp = compOf(b);
      const diff = coefs[off] - prev[comp];
      prev[comp] = coefs[off];
      const n = magnitude(diff);
      dc(t, n, diff < 0 ? (diff - 1) & ((1 << n) - 1) : diff, n);
      let run = 0;
      for (let i = 1; i < 64; i++) {
        const v = coefs[off + i];
        if (v === 0) { run++; continue; }
        while (run > 15) { ac(t, 0xf0, 0, 0); run -= 16; }
        const m = magnitude(v);
        ac(t, (run << 4) | m, v < 0 ? (v - 1) & ((1 << m) - 1) : v, m);
        run = 0;
      }
      if (run) ac(t, 0, 0, 0);
    }
  };
  const nt = gray ? 1 : 2;
  const fdc = Array.from({ length: nt }, () => new Int32Array(257)), fac = Array.from({ length: nt }, () => new Int32Array(257));
  walk((t, s) => { fdc[t][s]++; }, (t, s) => { fac[t][s]++; });
  const hdc = fdc.map(huffman), hac = fac.map(huffman);

  const out = new Out(Math.round(W * H * 0.6) + 1024);
  out.u16(0xffd8);
  out.u16(0xffe0); out.u16(16); out.bytes([0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  out.u16(0xffdb); out.u16(2 + 65 * nt);
  for (const [id, q] of (gray ? [[0, qY]] : [[0, qY], [1, qC]]) as [number, number[]][]) { out.byte(id); for (let i = 0; i < 64; i++) out.byte(q[ZIGZAG[i]]); }
  const nc = gray ? 1 : 3;
  out.u16(0xffc0); out.u16(8 + 3 * nc); out.byte(8); out.u16(H); out.u16(W); out.byte(nc);
  out.bytes([1, (sh << 4) | sv, 0]);
  if (!gray) out.bytes([2, 0x11, 1, 3, 0x11, 1]);
  out.u16(0xffc4);
  out.u16(2 + [...hdc, ...hac].reduce((n, h) => n + 17 + h.vals.length, 0));
  hdc.forEach((h, t) => { out.byte(t); out.bytes(h.bits); out.bytes(h.vals); });
  hac.forEach((h, t) => { out.byte(0x10 | t); out.bytes(h.bits); out.bytes(h.vals); });
  out.u16(0xffda); out.u16(6 + 2 * nc); out.byte(nc);
  out.bytes([1, 0x00]);
  if (!gray) out.bytes([2, 0x11, 3, 0x11]);
  out.bytes([0, 63, 0]);
  walk(
    (t, s, v, n) => { out.bits(hdc[t].code[s], hdc[t].len[s]); if (n) out.bits(v, n); },
    (t, s, v, n) => { out.bits(hac[t].code[s], hac[t].len[s]); if (n) out.bits(v, n); },
  );
  out.flush();
  out.u16(0xffd9);
  return out.buf.slice(0, out.n);
}
