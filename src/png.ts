// Escritura de PNG sin dependencias nativas (compresión con fflate).
import { zlibSync } from 'fflate';
import type { Pixels } from './pixels.ts';
import { crc32 } from './zip.ts';

/** Monta un PNG a partir de datos IDAT ya comprimidos (zlib) y, si es de paleta, su PLTE. */
export function pngFile(width: number, height: number, colorType: number, bitDepth: number, zlibData: Uint8Array, palette?: Uint8Array): Uint8Array {
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set([type.charCodeAt(0), type.charCodeAt(1), type.charCodeAt(2), type.charCodeAt(3)], 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  ihdr.set([bitDepth, colorType, 0, 0, 0], 8);
  const parts = [Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (palette) parts.push(chunk('PLTE', palette));
  parts.push(chunk('IDAT', zlibData), chunk('IEND', new Uint8Array()));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/**
 * Codifica píxeles RGBA como PNG de 8 bits: gris (si `gray`) o RGB. El alfa se compone sobre blanco
 * (las páginas de cómic no lo necesitan). Cada fila usa el filtro que menos ocupa (heurística
 * estándar: la menor suma de valores absolutos). `level`, la compresión de zlib (1–9): con 9, un 3 %
 * menos que con 6 (el de por defecto) y unas cuatro veces más lento.
 */
export function encodePng(px: Pixels, gray = false, level: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 = 6): Uint8Array {
  const { width, height, data } = px;
  const ch = gray ? 1 : 3;
  const rowLen = width * ch;
  const rows = new Uint8Array(height * rowLen);
  for (let i = 0, o = 0; i < width * height; i++) {
    const a = data[i * 4 + 3] / 255;
    const r = data[i * 4] * a + 255 * (1 - a), g = data[i * 4 + 1] * a + 255 * (1 - a), b = data[i * 4 + 2] * a + 255 * (1 - a);
    if (gray) rows[o++] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    else { rows[o++] = Math.round(r); rows[o++] = Math.round(g); rows[o++] = Math.round(b); }
  }
  const raw = new Uint8Array(height * (rowLen + 1));
  const cand = new Uint8Array(rowLen);
  for (let y = 0; y < height; y++) {
    const cur = rows.subarray(y * rowLen, (y + 1) * rowLen);
    const prev = y ? rows.subarray((y - 1) * rowLen, y * rowLen) : undefined;
    let best = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      if (f >= 2 && !prev) break;
      let sum = 0;
      for (let i = 0; i < rowLen; i++) {
        const a = i >= ch ? cur[i - ch] : 0, b = prev ? prev[i] : 0, c = prev && i >= ch ? prev[i - ch] : 0;
        let pred = 0;
        if (f === 1) pred = a;
        else if (f === 2) pred = b;
        else if (f === 3) pred = (a + b) >> 1;
        else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        const v = (cur[i] - pred) & 0xff;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = f; }
    }
    const out = raw.subarray(y * (rowLen + 1), (y + 1) * (rowLen + 1));
    out[0] = best;
    for (let i = 0; i < rowLen; i++) {
      const a = i >= ch ? cur[i - ch] : 0, b = prev ? prev[i] : 0, c = prev && i >= ch ? prev[i - ch] : 0;
      let pred = 0;
      if (best === 1) pred = a;
      else if (best === 2) pred = b;
      else if (best === 3) pred = (a + b) >> 1;
      else if (best === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cand[i] = (cur[i] - pred) & 0xff;
    }
    out.set(cand, 1);
  }
  return pngFile(width, height, gray ? 0 : 2, 8, zlibSync(raw, { level }));
}

/** ¿Es la imagen gris (R = G = B en todos los píxeles)? Así se puede guardar como PNG en escala de grises. */
export function isGray(px: Pixels): boolean {
  const d = px.data;
  for (let i = 0; i < d.length; i += 4) if (d[i] !== d[i + 1] || d[i] !== d[i + 2]) return false;
  return true;
}
