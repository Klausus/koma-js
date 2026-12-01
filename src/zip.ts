// Lector de ZIP de acceso aleatorio: lee el índice central y cada entrada bajo demanda.
// Soporta ZIP64, métodos "stored" (0) y "deflate" (8), nombres UTF-8 o CP437, y comprueba el CRC32.
import { Inflate, inflateSync } from 'fflate';
import type { RandomAccessSource } from './sources.ts';

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  crc32: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

/** Límites de seguridad al leer (spec §9). */
export interface ZipLimits {
  /** Número máximo de entradas. */
  maxEntries: number;
  /** Tamaño descomprimido máximo de una entrada. */
  maxEntrySize: number;
  /** Suma máxima de tamaños descomprimidos declarados. */
  maxTotalSize: number;
  /** Proporción máxima descomprimido/comprimido (protección contra zip bombs), para entradas de más de 1 MB. */
  maxRatio: number;
}

export const DEFAULT_LIMITS: ZipLimits = {
  maxEntries: 20_000,
  maxEntrySize: 512 * 1024 ** 2,
  maxTotalSize: 8 * 1024 ** 3,
  maxRatio: 1_000,
};

export class ZipError extends Error {}

const u16 = (b: Uint8Array, o: number) => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
const u64 = (b: Uint8Array, o: number) => u32(b, o) + u32(b, o + 4) * 2 ** 32;

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

function decodeName(bytes: Uint8Array, utf8Flag: boolean): string {
  if (utf8Flag) return new TextDecoder().decode(bytes);
  try {
    // Muchas herramientas escriben UTF-8 sin activar la marca: se prueba primero.
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return Array.from(bytes, (c) => (c < 128 ? String.fromCharCode(c) : CP437[c - 128])).join('');
  }
}

let CRC_TABLE: Uint32Array | undefined;
export function crc32(data: Uint8Array): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export class ZipReader {
  readonly source: RandomAccessSource;
  readonly limits: ZipLimits;
  private readonly byName: Map<string, ZipEntry>;

  private constructor(source: RandomAccessSource, byName: Map<string, ZipEntry>, limits: ZipLimits) {
    this.source = source;
    this.byName = byName;
    this.limits = limits;
  }

  /** Abre un ZIP leyendo solo su final (EOCD) y su índice central. */
  static async open(source: RandomAccessSource, limits: Partial<ZipLimits> = {}): Promise<ZipReader> {
    const lim = { ...DEFAULT_LIMITS, ...limits };
    if (source.size < 22) throw new ZipError('No es un archivo ZIP (demasiado pequeño).');

    // EOCD: últimos 22 bytes más un comentario de hasta 65535 bytes.
    const tailLen = Math.min(source.size, 22 + 0xffff);
    const tailStart = source.size - tailLen;
    const tail = await source.read(tailStart, tailLen);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (u32(tail, i) === SIG_EOCD && i + 22 + u16(tail, i + 20) <= tail.length) { e = i; break; }
    }
    if (e < 0) throw new ZipError('No es un archivo ZIP (no se encuentra el final del índice central).');

    let count = u16(tail, e + 10);
    let cdSize = u32(tail, e + 12);
    let cdOffset = u32(tail, e + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const loc = e - 20;
      if (loc < 0 || u32(tail, loc) !== SIG_EOCD64_LOCATOR) throw new ZipError('ZIP64 sin localizador del índice.');
      const rec = await source.read(u64(tail, loc + 8), 56);
      if (u32(rec, 0) !== SIG_EOCD64) throw new ZipError('ZIP64 con registro de final de índice inválido.');
      count = u64(rec, 32);
      cdSize = u64(rec, 40);
      cdOffset = u64(rec, 48);
    }
    if (count > lim.maxEntries) throw new ZipError(`El archivo tiene ${count} entradas; el máximo es ${lim.maxEntries}.`);
    if (cdOffset + cdSize > source.size) throw new ZipError('El índice central está fuera del archivo.');

    const cd = await source.read(cdOffset, cdSize);
    const byName = new Map<string, ZipEntry>();
    let p = 0;
    let total = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cd.length || u32(cd, p) !== SIG_CENTRAL) throw new ZipError('Índice central dañado.');
      const flags = u16(cd, p + 8);
      const nameLen = u16(cd, p + 28);
      const extraLen = u16(cd, p + 30);
      const commentLen = u16(cd, p + 32);
      const entry: ZipEntry = {
        name: decodeName(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0),
        method: u16(cd, p + 10),
        crc32: u32(cd, p + 16),
        compressedSize: u32(cd, p + 20),
        size: u32(cd, p + 24),
        localHeaderOffset: u32(cd, p + 42),
        encrypted: (flags & 1) !== 0,
      };
      // Campo extra ZIP64: los valores que son 0xFFFFFFFF van ahí, en este orden.
      let x = p + 46 + nameLen;
      const xEnd = x + extraLen;
      while (x + 4 <= xEnd) {
        const id = u16(cd, x);
        const len = u16(cd, x + 2);
        if (id === 0x0001) {
          let q = x + 4;
          if (entry.size === 0xffffffff) { entry.size = u64(cd, q); q += 8; }
          if (entry.compressedSize === 0xffffffff) { entry.compressedSize = u64(cd, q); q += 8; }
          if (entry.localHeaderOffset === 0xffffffff) { entry.localHeaderOffset = u64(cd, q); q += 8; }
        }
        x += 4 + len;
      }
      p += 46 + nameLen + extraLen + commentLen;
      if (entry.name.endsWith('/')) continue; // carpetas
      total += entry.size;
      if (total > lim.maxTotalSize) throw new ZipError('El contenido descomprimido supera el tamaño máximo permitido.');
      byName.set(entry.name, entry);
    }
    return new ZipReader(source, byName, lim);
  }

  /** Nombres de los ficheros, en el orden del índice central. */
  names(): string[] {
    return [...this.byName.keys()];
  }

  has(name: string): boolean {
    return this.byName.has(name);
  }

  entry(name: string): ZipEntry | undefined {
    return this.byName.get(name);
  }

  /** Lee y descomprime una entrada; comprueba límites, tamaño y CRC32. */
  async read(name: string): Promise<Uint8Array> {
    const e = this.byName.get(name);
    if (!e) throw new ZipError(`«${name}» no existe en el archivo.`);
    if (e.encrypted) throw new ZipError(`«${name}» está cifrado; no se admite.`);
    if (e.size > this.limits.maxEntrySize) throw new ZipError(`«${name}» supera el tamaño máximo por entrada.`);
    if (e.size > 1024 ** 2 && e.size / Math.max(1, e.compressedSize) > this.limits.maxRatio) {
      throw new ZipError(`«${name}» tiene una proporción de compresión sospechosa (posible zip bomb).`);
    }
    const start = await this.dataStart(e);
    const raw = await this.source.read(start, e.compressedSize);
    let data: Uint8Array;
    if (e.method === 0) data = raw;
    else if (e.method === 8) data = inflateSync(raw, { out: new Uint8Array(e.size) });
    else throw new ZipError(`«${name}» usa un método de compresión no admitido (${e.method}).`);
    if (data.length !== e.size) throw new ZipError(`«${name}» tiene un tamaño distinto del declarado.`);
    if (crc32(data) !== e.crc32) throw new ZipError(`«${name}» está dañado (CRC32 incorrecto).`);
    return data;
  }

  /**
   * Lee solo los primeros `n` bytes (descomprimidos) de una entrada, p. ej. para la cabecera de una
   * imagen. Si está comprimida, se descomprime por trozos hasta tener `n` bytes. Sin comprobar el
   * CRC32: no se lee entera.
   */
  async readHead(name: string, n: number): Promise<Uint8Array> {
    const e = this.byName.get(name);
    if (!e) throw new ZipError(`«${name}» no existe en el archivo.`);
    if (e.encrypted) throw new ZipError(`«${name}» está cifrado; no se admite.`);
    const want = Math.min(n, e.size);
    const start = await this.dataStart(e);
    if (e.method === 0) return this.source.read(start, want);
    if (e.method !== 8) throw new ZipError(`«${name}» usa un método de compresión no admitido (${e.method}).`);
    const parts: Uint8Array[] = [];
    let got = 0;
    const inflate = new Inflate((chunk) => { parts.push(chunk); got += chunk.length; });
    const STEP = 32 * 1024;
    for (let off = 0; off < e.compressedSize && got < want; off += STEP) {
      const len = Math.min(STEP, e.compressedSize - off);
      inflate.push(await this.source.read(start + off, len), off + len >= e.compressedSize);
    }
    const out = new Uint8Array(Math.min(got, want));
    let o = 0;
    for (const part of parts) {
      if (o >= out.length) break;
      const take = part.subarray(0, out.length - o);
      out.set(take, o);
      o += take.length;
    }
    return out;
  }

  /**
   * Una entrada guardada sin comprimir como fuente propia, para abrir un ZIP dentro de otro
   * (`koma.pack`, spec §2.5). undefined si no existe, está cifrada o está comprimida.
   */
  async storedSource(name: string): Promise<RandomAccessSource | undefined> {
    const e = this.byName.get(name);
    if (!e || e.encrypted || e.method !== 0) return undefined;
    const start = await this.dataStart(e);
    const src = this.source;
    return { size: e.size, read: (o, n) => src.read(start + o, Math.max(0, Math.min(n, e.size - o))) };
  }

  /** Posición de los datos de una entrada (tras su cabecera local). */
  private async dataStart(e: ZipEntry): Promise<number> {
    const local = await this.source.read(e.localHeaderOffset, 30);
    if (u32(local, 0) !== SIG_LOCAL) throw new ZipError(`Cabecera local de «${e.name}» dañada.`);
    return e.localHeaderOffset + 30 + u16(local, 26) + u16(local, 28);
  }
}
