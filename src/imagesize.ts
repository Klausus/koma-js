// Tamaño y tipo de imagen leyendo solo su cabecera (JPEG, PNG, WebP, GIF), sin decodificarla.

export interface ImageInfo { width: number; height: number; mediaType: string }

const be16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const be32 = (b: Uint8Array, o: number) => ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3];
const le16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const le24 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);

/** Tamaño de la imagen a partir de sus primeros bytes, o undefined si no se reconoce o faltan bytes. */
export function imageInfo(b: Uint8Array): ImageInfo | undefined {
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return { width: be32(b, 16), height: be32(b, 20), mediaType: 'image/png' };
  }
  if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { width: le16(b, 6), height: le16(b, 8), mediaType: 'image/gif' };
  }
  if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45) {
    const chunk = String.fromCharCode(b[12], b[13], b[14], b[15]);
    if (chunk === 'VP8X') return { width: le24(b, 24) + 1, height: le24(b, 27) + 1, mediaType: 'image/webp' };
    if (chunk === 'VP8 ') return { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff, mediaType: 'image/webp' };
    if (chunk === 'VP8L') {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1, mediaType: 'image/webp' };
    }
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { i += marker === 0xff ? 1 : 2; continue; }
      const len = be16(b, i + 2);
      // SOF0–SOF15 salvo DHT (C4), JPG (C8) y DAC (CC)
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: be16(b, i + 7), height: be16(b, i + 5), mediaType: 'image/jpeg' };
      }
      i += 2 + len;
    }
  }
  return undefined;
}

const EXT: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', jxl: 'image/jxl', bmp: 'image/bmp',
};

/** Tipo de imagen según la extensión del nombre, o undefined si no es una imagen conocida. */
export function mediaTypeOf(name: string): string | undefined {
  return EXT[name.split('.').pop()?.toLowerCase() ?? ''];
}

/**
 * Tamaño de una imagen leyendo lo mínimo: los primeros 64 KB y, si no bastan (un JPEG con muchos
 * metadatos antes del tamaño), 1 MB. Solo si tampoco basta, o no se puede leer por partes, la imagen
 * entera.
 */
export async function probeImage(file: { read(): Promise<Uint8Array>; readHead?(n: number): Promise<Uint8Array> }): Promise<ImageInfo | undefined> {
  if (file.readHead) {
    for (const n of [64 * 1024, 1024 * 1024]) {
      const head = await file.readHead(n);
      const info = imageInfo(head);
      if (info) return info;
      if (head.length < n) break; // ya era la imagen entera
    }
  }
  return imageInfo(await file.read());
}
