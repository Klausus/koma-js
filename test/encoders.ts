// Codificadores mínimos de WebP sin pérdida (VP8L) y GIF para generar imágenes de prueba en blanco y
// negro sin ficheros binarios en el repositorio. Solo para pruebas: no comprimen.
import type { Pixels } from '../src/index.ts';

class BitWriter {
  private bytes: number[] = [];
  private acc = 0;
  private n = 0;
  /** Escribe `bits` bits de `v`, empezando por el menos significativo. */
  write(v: number, bits: number) {
    for (let i = 0; i < bits; i++) {
      this.acc |= ((v >>> i) & 1) << this.n;
      if (++this.n === 8) { this.bytes.push(this.acc); this.acc = 0; this.n = 0; }
    }
  }
  done(): Uint8Array {
    if (this.n) this.bytes.push(this.acc);
    return Uint8Array.from(this.bytes);
  }
}

const le32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const le16 = (v: number) => [v & 0xff, (v >>> 8) & 0xff];
const isWhite = (px: Pixels, i: number) => px.data[i * 4] >= 128;

/**
 * WebP sin pérdida de una imagen en blanco y negro (cada píxel se toma como blanco o negro).
 * Sin transformaciones ni caché de color: códigos de prefijo "simples" de 1 bit para verde, rojo y
 * azul (0 o 255) y de 0 bits para el alfa (255) y las distancias.
 */
export function encodeWebpBW(px: Pixels): Uint8Array {
  const w = new BitWriter();
  w.write(0x2f, 8); // firma VP8L
  w.write(px.width - 1, 14);
  w.write(px.height - 1, 14);
  w.write(0, 1); // sin alfa
  w.write(0, 3); // versión 0
  w.write(0, 1); // sin transformaciones
  w.write(0, 1); // sin caché de color
  w.write(0, 1); // sin metacódigos de prefijo
  const twoSymbols = () => { w.write(1, 1); w.write(1, 1); w.write(0, 1); w.write(0, 1); w.write(255, 8); }; // {0, 255}
  const oneSymbol = (s: number) => { w.write(1, 1); w.write(0, 1); w.write(1, 1); w.write(s, 8); };
  twoSymbols(); // verde
  twoSymbols(); // rojo
  twoSymbols(); // azul
  oneSymbol(255); // alfa
  oneSymbol(0); // distancias (no se usan)
  for (let i = 0; i < px.width * px.height; i++) {
    const bit = isWhite(px, i) ? 1 : 0; // código canónico: 0 → 0, 255 → 1
    w.write(bit, 1); w.write(bit, 1); w.write(bit, 1);
  }
  const data = w.done();
  const pad = data.length % 2;
  return Uint8Array.from([
    ...new TextEncoder().encode('RIFF'), ...le32(4 + 8 + data.length + pad), ...new TextEncoder().encode('WEBPVP8L'),
    ...le32(data.length), ...data, ...(pad ? [0] : []),
  ]);
}

/**
 * GIF de una imagen en blanco y negro. LZW sin compresión real: un código de borrado cada dos
 * píxeles, así el tamaño de código se queda en 3 bits.
 */
export function encodeGifBW(px: Pixels): Uint8Array {
  const w = new BitWriter();
  const CLEAR = 4, EOI = 5;
  const n = px.width * px.height;
  for (let i = 0; i < n; i += 2) {
    w.write(CLEAR, 3);
    w.write(isWhite(px, i) ? 1 : 0, 3);
    if (i + 1 < n) w.write(isWhite(px, i + 1) ? 1 : 0, 3);
  }
  w.write(EOI, 3);
  const lzw = w.done();
  const blocks: number[] = [];
  for (let o = 0; o < lzw.length; o += 255) {
    const part = lzw.subarray(o, o + 255);
    blocks.push(part.length, ...part);
  }
  return Uint8Array.from([
    ...new TextEncoder().encode('GIF89a'), ...le16(px.width), ...le16(px.height), 0x80, 0, 0, // paleta global de 2 colores
    0, 0, 0, 255, 255, 255, // 0 = negro, 1 = blanco
    0x2c, ...le16(0), ...le16(0), ...le16(px.width), ...le16(px.height), 0,
    2, ...blocks, 0, // tamaño mínimo de código LZW: 2
    0x3b,
  ]);
}
