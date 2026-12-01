// Escritura de CBZ en streaming: koma.json primero (spec §2.1), imágenes sin recomprimir, y un
// fichero cada vez (solo el fichero en curso está en memoria).
//
// El formato ZIP se escribe aquí mismo: la compresión en streaming de fflate 0.8.3 (Zip + ZipDeflate,
// niveles ≥ 6) genera flujos corruptos con ciertos datos. Se usa solo deflateSync, y cada entrada
// comprimida se verifica (descomprimiendo y comparando el CRC) antes de escribirla.
import { deflateSync, inflateSync, strToU8 } from 'fflate';
import type { InputFile } from './import.ts';
import { buildComicInfo } from './comicinfo-write.ts';
import type { Manifest, TranslationFile } from './types.ts';
import { crc32 } from './zip.ts';

/** Recibe los trozos del ZIP en orden. */
export type Sink = (chunk: Uint8Array) => void | Promise<void>;

export interface WriteOptions {
  /** Fecha de los ficheros (por defecto, ahora). */
  date?: Date;
  /** Forzar ZIP64 aunque no haga falta (para pruebas). */
  forceZip64?: boolean;
  /**
   * Escribir un ComicInfo.xml coherente con koma.json, para los lectores que no conocen Koma. Si el
   * cómic ya traía uno, se conserva y solo se actualizan los campos que Koma conoce. Por defecto, sí.
   */
  comicInfo?: boolean;
  /**
   * Recursos de las extensiones (spec §2.5): se escriben en `koma.pack`, sin comprimir, en lugar del
   * que traiga `files`. Con un array vacío no se escribe ninguno. Si se omite, se conserva el original.
   */
  pack?: PackEntry[];
}

/** Un recurso dentro de `koma.pack` (p. ej. `depth/001.png`, spec §10.1). */
export interface PackEntry { name: string; data: Uint8Array }

const ALREADY_COMPRESSED = /\.(jpe?g|png|webp|gif|avif|jxl|zip|cbz|pack|mp3|ogg|opus|m4a)$/i;
const MAX32 = 0xffffffff;

class Bytes {
  private b: number[] = [];
  u16(v: number) { this.b.push(v & 0xff, (v >>> 8) & 0xff); return this; }
  u32(v: number) { this.u16(v & 0xffff); this.u16(Math.floor(v / 0x10000) & 0xffff); return this; }
  u64(v: number) { this.u32(v % 2 ** 32); this.u32(Math.floor(v / 2 ** 32)); return this; }
  raw(a: Uint8Array) { for (const x of a) this.b.push(x); return this; }
  get length() { return this.b.length; }
  out() { return Uint8Array.from(this.b); }
}

function dosDateTime(d: Date) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

interface CentralEntry { name: Uint8Array; method: number; crc: number; csize: number; usize: number; offset: number }

/** Comprime con deflate y verifica el resultado; si algo no cuadra, devuelve undefined (se guarda sin comprimir). */
function safeDeflate(bytes: Uint8Array, crc: number): Uint8Array | undefined {
  const data = deflateSync(bytes, { level: 6 });
  if (data.length >= bytes.length) return undefined;
  try {
    const back = inflateSync(data, { out: new Uint8Array(bytes.length) });
    return back.length === bytes.length && crc32(back) === crc ? data : undefined;
  } catch {
    return undefined;
  }
}

/** Escritor de ZIP en streaming: entradas en orden y el índice central al final. */
function zipWriter(sink: Sink, opts: { date?: Date; forceZip64?: boolean }) {
  const { time, date } = dosDateTime(opts.date ?? new Date());
  const central: CentralEntry[] = [];
  let offset = 0;
  const emit = async (chunk: Uint8Array) => { await sink(chunk); offset += chunk.length; };

  const add = async (nameStr: string, bytes: Uint8Array, compress = !ALREADY_COMPRESSED.test(nameStr)) => {
    const name = strToU8(nameStr);
    const crc = crc32(bytes);
    const deflated = compress ? safeDeflate(bytes, crc) : undefined;
    const method = deflated ? 8 : 0;
    const data = deflated ?? bytes;
    const zip64 = !!opts.forceZip64 || bytes.length >= MAX32 || data.length >= MAX32 || offset >= MAX32;
    const h = new Bytes()
      .u32(0x04034b50).u16(zip64 ? 45 : 20).u16(0x0800).u16(method).u16(time).u16(date).u32(crc)
      .u32(zip64 ? MAX32 : data.length).u32(zip64 ? MAX32 : bytes.length).u16(name.length).u16(zip64 ? 20 : 0)
      .raw(name);
    if (zip64) h.u16(0x0001).u16(16).u64(bytes.length).u64(data.length);
    central.push({ name, method, crc, csize: data.length, usize: bytes.length, offset });
    await emit(h.out());
    await emit(data);
  };

  const finish = async () => {
    const cdStart = offset;
    for (const e of central) {
      const big = { usize: !!opts.forceZip64 || e.usize >= MAX32, csize: !!opts.forceZip64 || e.csize >= MAX32, offset: !!opts.forceZip64 || e.offset >= MAX32 };
      const extraLen = (big.usize ? 8 : 0) + (big.csize ? 8 : 0) + (big.offset ? 8 : 0);
      const c = new Bytes()
        .u32(0x02014b50).u16(extraLen ? 45 : 20).u16(extraLen ? 45 : 20).u16(0x0800).u16(e.method).u16(time).u16(date).u32(e.crc)
        .u32(big.csize ? MAX32 : e.csize).u32(big.usize ? MAX32 : e.usize).u16(e.name.length).u16(extraLen ? extraLen + 4 : 0).u16(0)
        .u16(0).u16(0).u32(0).u32(big.offset ? MAX32 : e.offset).raw(e.name);
      if (extraLen) {
        c.u16(0x0001).u16(extraLen);
        if (big.usize) c.u64(e.usize);
        if (big.csize) c.u64(e.csize);
        if (big.offset) c.u64(e.offset);
      }
      await emit(c.out());
    }
    const cdSize = offset - cdStart;
    const zip64End = !!opts.forceZip64 || central.length >= 0xffff || cdStart >= MAX32 || cdSize >= MAX32;
    const end = new Bytes();
    if (zip64End) {
      const recordOffset = offset;
      end.u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0).u64(central.length).u64(central.length).u64(cdSize).u64(cdStart);
      end.u32(0x07064b50).u32(0).u64(recordOffset).u32(1);
    }
    end.u32(0x06054b50).u16(0).u16(0)
      .u16(zip64End ? 0xffff : central.length).u16(zip64End ? 0xffff : central.length)
      .u32(zip64End ? MAX32 : cdSize).u32(zip64End ? MAX32 : cdStart).u16(0);
    await emit(end.out());
  };

  return { add, finish };
}

/** Construye un `koma.pack` (spec §2.5): un ZIP con todas las entradas sin comprimir. */
export async function buildPack(entries: PackEntry[], opts: { date?: Date } = {}): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const z = zipWriter((c) => { chunks.push(c); }, opts);
  for (const e of entries) await z.add(e.name, e.data, false);
  await z.finish();
  return concat(chunks);
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/**
 * Escribe un CBZ: koma.json (y los JSON extra, p. ej. traducciones) y después los ficheros.
 * Las imágenes y otros ficheros ya comprimidos se guardan sin recomprimir, y `koma.pack` siempre
 * sin comprimir (spec §2.5).
 */
export async function writeCbz(
  manifest: Manifest,
  files: InputFile[],
  sink: Sink,
  extra: { name: string; data: unknown }[] = [],
  opts: WriteOptions = {},
): Promise<void> {
  const z = zipWriter(sink, opts);
  const add = (name: string, bytes: Uint8Array) => z.add(name, bytes);

  const json = (v: unknown) => strToU8(JSON.stringify(v, null, 2) + '\n');
  await add('koma.json', json(manifest));
  for (const e of extra) await add(e.name, json(e.data));
  const written = new Set(['koma.json', ...extra.map((e) => e.name)]);
  if (opts.comicInfo !== false) {
    const original = files.find((f) => f.name.toLowerCase() === 'comicinfo.xml');
    const existing = original ? new TextDecoder().decode(await original.read()) : undefined;
    const translations = extra.map((e) => e.data as TranslationFile).filter((d) => d && typeof d === 'object' && 'texts' in d);
    const name = original?.name ?? 'ComicInfo.xml';
    await add(name, strToU8(buildComicInfo(manifest, translations, existing)));
    written.add(name);
  }
  if (opts.pack) {
    if (opts.pack.length) await z.add('koma.pack', await buildPack(opts.pack, opts), false);
    written.add('koma.pack');
  }
  for (const f of files) {
    if (written.has(f.name)) continue;
    written.add(f.name);
    await z.add(f.name, await f.read(), f.name === 'koma.pack' ? false : undefined);
  }
  await z.finish();
}

/** Escribe el CBZ en memoria (útil en el navegador o para archivos pequeños). */
export async function writeCbzBytes(manifest: Manifest, files: InputFile[], extra?: { name: string; data: unknown }[], opts?: WriteOptions): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await writeCbz(manifest, files, (c) => { chunks.push(c); }, extra, opts);
  return concat(chunks);
}
