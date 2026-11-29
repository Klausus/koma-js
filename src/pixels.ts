// Píxeles de una imagen y decodificación de PNG sin dependencias nativas (solo fflate).
// Lo usa la detección de viñetas del importador de webtoon. JPEG se decodifica aparte
// (jpeg-js en Node, el propio navegador en la web) a través de un `Decoder`.
import { unzlibSync } from 'fflate';

/** Imagen decodificada en RGBA, 8 bits por canal. */
export interface Pixels {
  width: number;
  height: number;
  data: Uint8Array;
}

/** Decodifica una imagen; undefined si el formato no está soportado. */
export type Decoder = (bytes: Uint8Array, name: string) => Promise<Pixels | undefined> | Pixels | undefined;

const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];

/**
 * PNG de 8 bits por canal: escala de grises, RGB, paleta, gris con alfa y RGBA, con los cinco
 * filtros de fila. No admite PNG entrelazados ni de 16 bits (devuelve undefined).
 */
export function decodePng(b: Uint8Array, maxPixels = 200_000_000): Pixels | undefined {
  if (b.length < 33 || b[0] !== 0x89 || b[1] !== 0x50 || b[2] !== 0x4e || b[3] !== 0x47) return undefined;
  const width = be32(b, 16), height = be32(b, 20), depth = b[24], color = b[25], interlace = b[28];
  if (depth !== 8 || interlace !== 0 || width * height > maxPixels) return undefined;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color as 0 | 2 | 3 | 4 | 6];
  if (!channels) return undefined;

  const idat: Uint8Array[] = [];
  let palette: Uint8Array | undefined;
  let alphaPalette: Uint8Array | undefined;
  for (let o = 8; o + 8 <= b.length;) {
    const len = be32(b, o);
    const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    const data = b.subarray(o + 8, o + 8 + len);
    if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') alphaPalette = data;
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  if (color === 3 && !palette) return undefined;
  const joined = new Uint8Array(idat.reduce((n, c) => n + c.length, 0));
  let p = 0;
  for (const c of idat) { joined.set(c, p); p += c.length; }
  const raw = unzlibSync(joined);

  const stride = width * channels;
  if (raw.length < height * (stride + 1)) return undefined;
  const cur = new Uint8Array(stride);
  const prev = new Uint8Array(stride);
  const out = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? cur[i - channels] : 0;
      const up = prev[i];
      const c = i >= channels ? prev[i - channels] : 0;
      let v = row[i];
      if (filter === 1) v += a;
      else if (filter === 2) v += up;
      else if (filter === 3) v += (a + up) >> 1;
      else if (filter === 4) {
        const pa = Math.abs(up - c), pb = Math.abs(a - c), pc = Math.abs(a + up - 2 * c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      }
      cur[i] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = x * channels;
      if (color === 0) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = 255; }
      else if (color === 4) { out[o] = out[o + 1] = out[o + 2] = cur[s]; out[o + 3] = cur[s + 1]; }
      else if (color === 2) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = 255; }
      else if (color === 6) { out[o] = cur[s]; out[o + 1] = cur[s + 1]; out[o + 2] = cur[s + 2]; out[o + 3] = cur[s + 3]; }
      else {
        const k = cur[s];
        out[o] = palette![k * 3]; out[o + 1] = palette![k * 3 + 1]; out[o + 2] = palette![k * 3 + 2];
        out[o + 3] = alphaPalette && k < alphaPalette.length ? alphaPalette[k] : 255;
      }
    }
    prev.set(cur);
  }
  return { width, height, data: out };
}
