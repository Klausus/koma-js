// Lector de PDF mínimo, sin dependencias, para importar cómics distribuidos en PDF (páginas que son
// imágenes). Lee el PDF por partes desde un RandomAccessSource: índice clásico o en flujo (PDF 1.5),
// objetos comprimidos, actualizaciones incrementales y reconstrucción del índice si está roto.
// No interpreta fuentes ni dibuja: solo lo necesario para encontrar y extraer las imágenes.
import { Inflate, unzlibSync } from 'fflate';
import type { RandomAccessSource } from './sources.ts';

// --- Objetos ---------------------------------------------------------------------------------

export interface PdfName { t: 'name'; v: string }
export interface PdfString { t: 'str'; v: Uint8Array }
export interface PdfRef { t: 'ref'; n: number; g: number }
export interface PdfDict { t: 'dict'; d: Record<string, PdfObj> }
export interface PdfStream { t: 'stream'; d: Record<string, PdfObj>; start: number }
export interface PdfOp { t: 'op'; v: string }
export type PdfObj = null | boolean | number | PdfName | PdfString | PdfRef | PdfDict | PdfStream | PdfObj[];

export class PdfError extends Error {}
class NeedMore extends Error {}

export const isName = (o: unknown, v?: string): o is PdfName => typeof o === 'object' && o !== null && (o as PdfName).t === 'name' && (v === undefined || (o as PdfName).v === v);
export const isDict = (o: unknown): o is PdfDict => typeof o === 'object' && o !== null && (o as PdfDict).t === 'dict';
export const isStream = (o: unknown): o is PdfStream => typeof o === 'object' && o !== null && (o as PdfStream).t === 'stream';
export const isRef = (o: unknown): o is PdfRef => typeof o === 'object' && o !== null && (o as PdfRef).t === 'ref';
const isString = (o: unknown): o is PdfString => typeof o === 'object' && o !== null && (o as PdfString).t === 'str';

/** Diccionario de un dict o de un stream. */
export const dictOf = (o: PdfObj | undefined): Record<string, PdfObj> | undefined => (isDict(o) || isStream(o) ? o.d : undefined);

/** Texto de una cadena PDF: UTF-16BE con BOM, UTF-8 con BOM o PDFDocEncoding (≈ Latin-1). */
export function pdfText(o: PdfObj | undefined): string | undefined {
  if (!isString(o)) return undefined;
  const b = o.v;
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return new TextDecoder().decode(b.subarray(3));
  return new TextDecoder('latin1').decode(b);
}

// --- Léxico ----------------------------------------------------------------------------------

const WS = new Set([0, 9, 10, 12, 13, 32]);
const DELIM = new Set([40, 41, 60, 62, 91, 93, 123, 125, 47, 37]);

export class Lexer {
  buf: Uint8Array;
  pos: number;
  /** El búfer es todo lo que hay (al final de un fichero o un flujo de contenido): no pedir más. */
  complete: boolean;

  constructor(buf: Uint8Array, pos = 0, complete = true) {
    this.buf = buf;
    this.pos = pos;
    this.complete = complete;
  }

  private eof(): never | void {
    if (!this.complete) throw new NeedMore();
  }

  skipWs(): void {
    const b = this.buf;
    for (;;) {
      while (this.pos < b.length && WS.has(b[this.pos])) this.pos++;
      if (this.pos < b.length && b[this.pos] === 37) { // % comentario
        while (this.pos < b.length && b[this.pos] !== 10 && b[this.pos] !== 13) this.pos++;
        continue;
      }
      break;
    }
    if (this.pos >= b.length) this.eof();
  }

  /** Siguiente objeto, o un operador/palabra clave como { t: 'op' }. undefined al final. */
  next(): PdfObj | PdfOp | undefined {
    this.skipWs();
    const b = this.buf;
    if (this.pos >= b.length) return undefined;
    const c = b[this.pos];
    if (c === 60 && b[this.pos + 1] === 60) { // <<
      this.pos += 2;
      const d: Record<string, PdfObj> = {};
      for (;;) {
        this.skipWs();
        if (this.pos >= b.length) { this.eof(); throw new PdfError('Diccionario sin cerrar.'); }
        if (b[this.pos] === 62 && b[this.pos + 1] === 62) { this.pos += 2; break; }
        const k = this.next();
        if (!isName(k)) throw new PdfError('Clave de diccionario no válida.');
        const v = this.nextValue();
        d[k.v] = v;
      }
      return { t: 'dict', d };
    }
    if (c === 91) { // [
      this.pos++;
      const a: PdfObj[] = [];
      for (;;) {
        this.skipWs();
        if (this.pos >= b.length) { this.eof(); throw new PdfError('Lista sin cerrar.'); }
        if (b[this.pos] === 93) { this.pos++; break; }
        a.push(this.nextValue());
      }
      return a;
    }
    if (c === 40) return this.literal();
    if (c === 60) return this.hex();
    if (c === 47) { // /nombre
      let j = this.pos + 1;
      while (j < b.length && !WS.has(b[j]) && !DELIM.has(b[j])) j++;
      if (j >= b.length) this.eof();
      const raw = new TextDecoder('latin1').decode(b.subarray(this.pos + 1, j));
      this.pos = j;
      return { t: 'name', v: raw.replace(/#([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))) };
    }
    // Número, referencia (n g R) o palabra clave.
    let j = this.pos;
    while (j < b.length && !WS.has(b[j]) && !DELIM.has(b[j])) j++;
    if (j >= b.length) this.eof();
    if (j === this.pos) { this.pos++; return { t: 'op', v: String.fromCharCode(c) }; } // delimitador suelto: } { ) >
    const word = new TextDecoder('latin1').decode(b.subarray(this.pos, j));
    this.pos = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
      const num = Number(word);
      if (/^\d+$/.test(word)) {
        // ¿Referencia "n g R"?
        const save = this.pos;
        try {
          const m = /^\s+(\d+)\s+R(?=[\s/<>[\]()%]|$)/.exec(new TextDecoder('latin1').decode(b.subarray(this.pos, Math.min(b.length, this.pos + 32))));
          if (m && (this.pos + m[0].length < b.length || this.complete)) {
            this.pos += m[0].length;
            return { t: 'ref', n: num, g: Number(m[1]) };
          }
          if (!this.complete && b.length - this.pos < 32) throw new NeedMore();
        } catch (e) {
          if (e instanceof NeedMore) throw e;
          this.pos = save;
        }
      }
      return num;
    }
    if (word === 'true') return true;
    if (word === 'false') return false;
    if (word === 'null') return null;
    return { t: 'op', v: word };
  }

  /** Como next(), pero un operador aquí es un error de sintaxis. */
  nextValue(): PdfObj {
    const v = this.next();
    if (v === undefined) { this.eof(); throw new PdfError('Fin inesperado.'); }
    if (typeof v === 'object' && v !== null && !Array.isArray(v) && (v as PdfOp).t === 'op') {
      // Tolerancia: valores rotos se leen como null (los PDF reales traen de todo).
      return null;
    }
    return v as PdfObj;
  }

  private literal(): PdfString {
    const b = this.buf;
    const out: number[] = [];
    let depth = 1;
    let i = this.pos + 1;
    for (; i < b.length; i++) {
      const c = b[i];
      if (c === 92) { // \
        const n = b[++i];
        if (n === undefined) break;
        const map: Record<number, number> = { 110: 10, 114: 13, 116: 9, 98: 8, 102: 12, 40: 40, 41: 41, 92: 92 };
        if (map[n] !== undefined) out.push(map[n]);
        else if (n >= 48 && n <= 55) {
          let v = n - 48;
          for (let k = 0; k < 2 && b[i + 1] >= 48 && b[i + 1] <= 55; k++) v = v * 8 + (b[++i] - 48);
          out.push(v & 0xff);
        } else if (n === 13) { if (b[i + 1] === 10) i++; } else if (n !== 10) out.push(n);
        continue;
      }
      if (c === 40) depth++;
      else if (c === 41 && --depth === 0) break;
      out.push(c);
    }
    if (i >= b.length) { this.eof(); }
    this.pos = i + 1;
    return { t: 'str', v: Uint8Array.from(out) };
  }

  private hex(): PdfString {
    const b = this.buf;
    const end = b.indexOf(62, this.pos);
    if (end < 0) { this.eof(); throw new PdfError('Cadena hexadecimal sin cerrar.'); }
    const digits = new TextDecoder('latin1').decode(b.subarray(this.pos + 1, end)).replace(/[^0-9a-fA-F]/g, '');
    const s = digits.length % 2 ? digits + '0' : digits;
    const out = new Uint8Array(s.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = parseInt(s.slice(k * 2, k * 2 + 2), 16);
    this.pos = end + 1;
    return { t: 'str', v: out };
  }
}

// --- Filtros ---------------------------------------------------------------------------------

/** Filtros de imagen que no se decodifican aquí (sus datos son el formato de imagen). */
export const IMAGE_FILTERS = new Set(['DCTDecode', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);

function inflateTolerant(data: Uint8Array): Uint8Array {
  try {
    return unzlibSync(data);
  } catch {
    // Flujos con la cola dañada o sin cabecera zlib: lo que se pueda descomprimir.
    const parts: Uint8Array[] = [];
    try {
      const inf = new Inflate((c) => { parts.push(c); });
      inf.push(data.subarray(data[0] === 0x78 ? 2 : 0), true);
    } catch { /* se queda con lo descomprimido hasta el error */ }
    const n = parts.reduce((a, p) => a + p.length, 0);
    if (!n) throw new PdfError('Flujo Flate dañado.');
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  }
}

function asciiHex(data: Uint8Array): Uint8Array {
  const s = new TextDecoder('latin1').decode(data).split('>')[0].replace(/[^0-9a-fA-F]/g, '');
  const t = s.length % 2 ? s + '0' : s;
  const out = new Uint8Array(t.length / 2);
  for (let k = 0; k < out.length; k++) out[k] = parseInt(t.slice(2 * k, 2 * k + 2), 16);
  return out;
}

function ascii85(data: Uint8Array): Uint8Array {
  const s = new TextDecoder('latin1').decode(data).replace(/^<~/, '').split('~>')[0].replace(/\s+/g, '');
  const out: number[] = [];
  let group: number[] = [];
  const flush = (n: number) => {
    while (group.length < 5) group.push(84);
    let v = 0;
    for (const g of group) v = v * 85 + g;
    const bytes = [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
    out.push(...bytes.slice(0, n));
    group = [];
  };
  for (const ch of s) {
    if (ch === 'z' && !group.length) { out.push(0, 0, 0, 0); continue; }
    group.push(ch.charCodeAt(0) - 33);
    if (group.length === 5) flush(4);
  }
  if (group.length) flush(group.length - 1);
  return Uint8Array.from(out);
}

function runLength(data: Uint8Array): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < data.length;) {
    const n = data[i++];
    if (n === 128) break;
    if (n < 128) { for (let k = 0; k <= n && i < data.length; k++) out.push(data[i++]); } else { const v = data[i++]; for (let k = 0; k < 257 - n; k++) out.push(v); }
  }
  return Uint8Array.from(out);
}

function lzw(data: Uint8Array, earlyChange: number): Uint8Array {
  const out: number[] = [];
  let dict: number[][] = [];
  const reset = () => { dict = []; for (let k = 0; k < 256; k++) dict.push([k]); dict.push([], []); };
  reset();
  let bits = 9, buf = 0, nbuf = 0, prev: number[] | undefined;
  for (let i = 0; i < data.length; i++) {
    buf = (buf << 8) | data[i];
    nbuf += 8;
    while (nbuf >= bits) {
      const code = (buf >>> (nbuf - bits)) & ((1 << bits) - 1);
      nbuf -= bits;
      if (code === 256) { reset(); bits = 9; prev = undefined; continue; }
      if (code === 257) return Uint8Array.from(out);
      let entry: number[];
      if (code < dict.length && dict[code].length) entry = dict[code];
      else if (prev) entry = [...prev, prev[0]];
      else return Uint8Array.from(out);
      out.push(...entry);
      if (prev) dict.push([...prev, entry[0]]);
      prev = entry;
      const size = dict.length + earlyChange;
      if (size >= 1 << bits && bits < 12) bits++;
    }
    buf &= (1 << nbuf) - 1;
  }
  return Uint8Array.from(out);
}

/** Deshace el predictor PNG (10–15) o TIFF (2) de /DecodeParms. */
function unpredict(data: Uint8Array, parms: Record<string, PdfObj> | undefined): Uint8Array {
  const predictor = Number(parms?.Predictor ?? 1);
  if (predictor <= 1) return data;
  const colors = Number(parms?.Colors ?? 1), bpc = Number(parms?.BitsPerComponent ?? 8), columns = Number(parms?.Columns ?? 1);
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  if (predictor === 2) {
    if (bpc !== 8) return data;
    const out = data.slice();
    for (let r = 0; r * rowLen < out.length; r++) for (let i = bpp; i < rowLen; i++) out[r * rowLen + i] = (out[r * rowLen + i] + out[r * rowLen + i - bpp]) & 0xff;
    return out;
  }
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  for (let r = 0; r < rows; r++) {
    const f = data[r * (rowLen + 1)];
    const src = r * (rowLen + 1) + 1, dst = r * rowLen;
    for (let i = 0; i < rowLen; i++) {
      const x = data[src + i];
      const a = i >= bpp ? out[dst + i - bpp] : 0;
      const b = r > 0 ? out[dst - rowLen + i] : 0;
      const c = r > 0 && i >= bpp ? out[dst - rowLen + i - bpp] : 0;
      let v = x;
      if (f === 1) v = x + a;
      else if (f === 2) v = x + b;
      else if (f === 3) v = x + ((a + b) >> 1);
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
      out[dst + i] = v & 0xff;
    }
  }
  return out;
}

export function filtersOf(d: Record<string, PdfObj>): { name: string; parms?: Record<string, PdfObj> }[] {
  const f = d.Filter ?? d.F;
  const p = d.DecodeParms ?? d.DP;
  const names = (Array.isArray(f) ? f : f ? [f] : []).map((x) => (isName(x) ? x.v : ''));
  const parms = Array.isArray(p) ? p : [p];
  return names.map((name, i) => ({ name, parms: dictOf(parms[i] as PdfObj) }));
}

/** Aplica los filtros indicados (no los de imagen). */
export function applyFilters(data: Uint8Array, filters: { name: string; parms?: Record<string, PdfObj> }[]): Uint8Array {
  let out = data;
  for (const { name, parms } of filters) {
    if (name === 'FlateDecode' || name === 'Fl') out = unpredict(inflateTolerant(out), parms);
    else if (name === 'LZWDecode' || name === 'LZW') out = unpredict(lzw(out, Number(parms?.EarlyChange ?? 1)), parms);
    else if (name === 'ASCIIHexDecode' || name === 'AHx') out = asciiHex(out);
    else if (name === 'ASCII85Decode' || name === 'A85') out = ascii85(out);
    else if (name === 'RunLengthDecode' || name === 'RL') out = runLength(out);
    else throw new PdfError(`Filtro no admitido: ${name}.`);
  }
  return out;
}

// --- Documento -------------------------------------------------------------------------------

type XrefEntry = { type: 1; offset: number } | { type: 2; stream: number; index: number };

export class PdfDocument {
  readonly src: RandomAccessSource;
  private readonly xref = new Map<number, XrefEntry>();
  private readonly cache = new Map<number, PdfObj>();
  private readonly objStreams = new Map<number, Promise<{ offsets: Map<number, number>; data: Uint8Array }>>();
  trailer: Record<string, PdfObj> = {};
  /** El índice estaba dañado y se ha reconstruido recorriendo el fichero. */
  rebuilt = false;

  private constructor(src: RandomAccessSource) {
    this.src = src;
  }

  static async open(src: RandomAccessSource): Promise<PdfDocument> {
    const doc = new PdfDocument(src);
    const head = await src.read(0, Math.min(1024, src.size));
    if (new TextDecoder('latin1').decode(head).indexOf('%PDF-') < 0) throw new PdfError('No es un PDF (falta la cabecera %PDF-).');
    try {
      const tailLen = Math.min(src.size, 4096);
      const tail = new TextDecoder('latin1').decode(await src.read(src.size - tailLen, tailLen));
      const m = [...tail.matchAll(/startxref\s+(\d+)/g)].pop();
      if (!m) throw new PdfError('Sin startxref.');
      await doc.loadXref(Number(m[1]), new Set());
      if (!isRef(doc.trailer.Root)) throw new PdfError('Sin /Root.');
      await doc.get(doc.trailer.Root);
    } catch {
      await doc.rebuild();
    }
    if (doc.trailer.Encrypt) throw new PdfError('El PDF está cifrado: no se admite (ábrelo y vuelve a guardarlo sin protección).');
    return doc;
  }

  /** Lee un objeto que empieza en `offset` (lee más si no cabe en el primer trozo). */
  private async parseAt(offset: number): Promise<PdfObj> {
    for (let size = 4096; ; size *= 4) {
      const n = Math.min(size, this.src.size - offset);
      const buf = await this.src.read(offset, n);
      const lex = new Lexer(buf, 0, offset + n >= this.src.size);
      try {
        lex.next(); lex.next(); // n g
        const kw = lex.next();
        if (!(typeof kw === 'object' && kw !== null && (kw as PdfOp).t === 'op' && (kw as PdfOp).v === 'obj')) throw new PdfError(`No hay un objeto en ${offset}.`);
        const value = lex.nextValue();
        lex.skipWs();
        if (isDict(value) && new TextDecoder('latin1').decode(buf.subarray(lex.pos, lex.pos + 6)) === 'stream') {
          let p = lex.pos + 6;
          if (buf[p] === 13) p++;
          if (buf[p] === 10) p++;
          return { t: 'stream', d: value.d, start: offset + p };
        }
        return value;
      } catch (e) {
        if (!(e instanceof NeedMore) || offset + n >= this.src.size) throw e instanceof NeedMore ? new PdfError(`Objeto incompleto en ${offset}.`) : e;
      }
    }
  }

  private async loadXref(offset: number, seen: Set<number>): Promise<void> {
    if (seen.has(offset) || seen.size > 64) return;
    seen.add(offset);
    const first = new TextDecoder('latin1').decode(await this.src.read(offset, Math.min(16, this.src.size - offset)));
    if (first.startsWith('xref')) {
      // Tabla clásica: se lee por trozos crecientes hasta encontrar el trailer completo.
      for (let size = 64 * 1024; ; size *= 4) {
        const n = Math.min(size, this.src.size - offset);
        const buf = await this.src.read(offset, n);
        const text = new TextDecoder('latin1').decode(buf);
        const t = text.indexOf('trailer');
        if (t < 0) { if (offset + n >= this.src.size) throw new PdfError('Tabla xref sin trailer.'); continue; }
        const lex = new Lexer(buf, t + 7, offset + n >= this.src.size);
        let trailer: PdfObj;
        try { trailer = lex.nextValue(); } catch (e) { if (e instanceof NeedMore) continue; throw e; }
        const lines = text.slice(4, t).split(/\r\n|\r|\n/).map((l) => l.trim()).filter(Boolean);
        let num = 0;
        for (const line of lines) {
          const parts = line.split(/\s+/);
          if (parts.length === 2) { num = Number(parts[0]); continue; }
          if (parts.length >= 3 && parts[2] === 'n' && !this.xref.has(num)) this.xref.set(num, { type: 1, offset: Number(parts[0]) });
          num++;
        }
        const td = dictOf(trailer) ?? {};
        this.mergeTrailer(td);
        if (typeof td.XRefStm === 'number') await this.loadXref(td.XRefStm, seen);
        if (typeof td.Prev === 'number') await this.loadXref(td.Prev, seen);
        return;
      }
    }
    // Índice en flujo (PDF 1.5).
    const obj = await this.parseAt(offset);
    if (!isStream(obj) || !isName(obj.d.Type, 'XRef')) throw new PdfError('Índice xref no válido.');
    const data = await this.streamBytes(obj);
    const w = (obj.d.W as number[]).map(Number);
    const size = Number(obj.d.Size);
    const index = Array.isArray(obj.d.Index) ? (obj.d.Index as number[]).map(Number) : [0, size];
    const rowLen = w[0] + w[1] + w[2];
    const field = (p: number, len: number) => { let v = 0; for (let k = 0; k < len; k++) v = v * 256 + data[p + k]; return v; };
    let p = 0;
    for (let s = 0; s + 1 < index.length; s += 2) {
      for (let k = 0; k < index[s + 1] && p + rowLen <= data.length; k++, p += rowLen) {
        const num = index[s] + k;
        const type = w[0] ? field(p, w[0]) : 1;
        const a = field(p + w[0], w[1]), b = field(p + w[0] + w[1], w[2]);
        if (this.xref.has(num)) continue;
        if (type === 1) this.xref.set(num, { type: 1, offset: a });
        else if (type === 2) this.xref.set(num, { type: 2, stream: a, index: b });
      }
    }
    this.mergeTrailer(obj.d);
    if (typeof obj.d.Prev === 'number') await this.loadXref(obj.d.Prev, seen);
  }

  /** Las claves del trailer más reciente mandan. */
  private mergeTrailer(d: Record<string, PdfObj>) {
    for (const [k, v] of Object.entries(d)) if (!(k in this.trailer)) this.trailer[k] = v;
  }

  /** Reconstruye el índice recorriendo el fichero en busca de "n g obj". */
  private async rebuild(): Promise<void> {
    this.rebuilt = true;
    this.xref.clear();
    this.cache.clear();
    this.objStreams.clear();
    this.trailer = {};
    const CHUNK = 4 * 1024 * 1024;
    const re = /(?:^|[\r\n\s])(\d+)\s+(\d+)\s+obj\b/g;
    for (let off = 0; off < this.src.size; off += CHUNK - 64) {
      const text = new TextDecoder('latin1').decode(await this.src.read(off, Math.min(CHUNK, this.src.size - off)));
      for (const m of text.matchAll(re)) {
        const at = off + m.index! + m[0].indexOf(m[1]);
        this.xref.set(Number(m[1]), { type: 1, offset: at });
      }
      for (const m of text.matchAll(/trailer\s*<</g)) {
        try {
          const lex = new Lexer(await this.src.read(off + m.index! + 7, Math.min(8192, this.src.size - off - m.index! - 7)), 0, true);
          this.trailer = { ...this.trailer, ...(dictOf(lex.nextValue()) ?? {}) };
        } catch { /* trailer ilegible */ }
      }
    }
    // Objetos dentro de flujos de objetos, y raíz si no hay trailer utilizable.
    for (const [num, e] of [...this.xref]) {
      if (e.type !== 1) continue;
      let o: PdfObj;
      try { o = await this.get({ t: 'ref', n: num, g: 0 }); } catch { continue; }
      const d = dictOf(o);
      if (isStream(o) && isName(d?.Type, 'ObjStm')) {
        try {
          const { offsets } = await this.objStream(num);
          for (const [n2, idx] of offsets) if (!this.xref.has(n2)) this.xref.set(n2, { type: 2, stream: num, index: idx });
        } catch { /* flujo dañado */ }
      }
      if (isStream(o) && isName(d?.Type, 'XRef')) for (const k of ['Root', 'Info', 'Encrypt']) if (d?.[k] && !this.trailer[k]) this.trailer[k] = d[k];
      if (!this.trailer.Root && isName(d?.Type, 'Catalog')) this.trailer.Root = { t: 'ref', n: num, g: 0 };
    }
    if (!isRef(this.trailer.Root)) throw new PdfError('PDF dañado: no se encuentra el catálogo (/Root).');
  }

  private objStream(num: number): Promise<{ offsets: Map<number, number>; data: Uint8Array }> {
    let p = this.objStreams.get(num);
    if (!p) {
      p = (async () => {
        const s = await this.get({ t: 'ref', n: num, g: 0 });
        if (!isStream(s)) throw new PdfError(`El objeto ${num} no es un flujo de objetos.`);
        const data = await this.streamBytes(s);
        const n = Number(s.d.N), first = Number(s.d.First);
        const lex = new Lexer(data, 0, true);
        const offsets = new Map<number, number>();
        for (let k = 0; k < n; k++) {
          const objNum = lex.nextValue() as number, off = lex.nextValue() as number;
          offsets.set(objNum, first + off);
        }
        return { offsets, data };
      })();
      this.objStreams.set(num, p);
    }
    return p;
  }

  /** Resuelve una referencia (o devuelve el valor tal cual). Los objetos que faltan son null. */
  async get(o: PdfObj | undefined): Promise<PdfObj> {
    if (!isRef(o)) return o ?? null;
    if (this.cache.has(o.n)) return this.cache.get(o.n)!;
    const e = this.xref.get(o.n);
    let v: PdfObj = null;
    if (e?.type === 1) v = await this.parseAt(e.offset);
    else if (e?.type === 2) {
      const { offsets, data } = await this.objStream(e.stream);
      const at = offsets.get(o.n);
      if (at !== undefined) v = new Lexer(data, at, true).nextValue();
    }
    this.cache.set(o.n, v);
    return v;
  }

  /** Longitud de los datos de un flujo (/Length directo o indirecto; si falla, hasta "endstream"). */
  async streamLength(s: PdfStream): Promise<number> {
    const len = await this.get(s.d.Length);
    if (typeof len === 'number' && len >= 0 && s.start + len <= this.src.size) {
      const after = new TextDecoder('latin1').decode(await this.src.read(s.start + len, Math.min(32, this.src.size - s.start - len)));
      if (/^\s*endstream/.test(after)) return len;
    }
    // /Length ausente o erróneo: se busca "endstream".
    for (let size = 64 * 1024; ; size *= 4) {
      const n = Math.min(size, this.src.size - s.start);
      const text = new TextDecoder('latin1').decode(await this.src.read(s.start, n));
      const i = text.indexOf('endstream');
      if (i >= 0) {
        let end = i;
        if (text[end - 1] === '\n') end--;
        if (text[end - 1] === '\r') end--;
        return end;
      }
      if (s.start + n >= this.src.size) return typeof len === 'number' ? Math.min(len, this.src.size - s.start) : n;
    }
  }

  /** Datos en bruto de un flujo (sin aplicar filtros). */
  async rawStream(s: PdfStream): Promise<Uint8Array> {
    return this.src.read(s.start, await this.streamLength(s));
  }

  /** Datos de un flujo con todos sus filtros aplicados (para flujos que no son imágenes). */
  async streamBytes(s: PdfStream): Promise<Uint8Array> {
    const d: Record<string, PdfObj> = { ...s.d };
    for (const k of ['Filter', 'DecodeParms', 'Length']) d[k] = await this.get(d[k]);
    if (Array.isArray(d.DecodeParms)) d.DecodeParms = await Promise.all((d.DecodeParms as PdfObj[]).map((x) => this.get(x)));
    return applyFilters(await this.rawStream(s), filtersOf(d));
  }

  /** Páginas en orden, con los atributos heredables resueltos. */
  async pages(): Promise<PdfPage[]> {
    const catalog = dictOf(await this.get(this.trailer.Root));
    const out: PdfPage[] = [];
    const seen = new Set<number>();
    const walk = async (node: PdfObj, inherited: Record<string, PdfObj>, ref?: PdfRef): Promise<void> => {
      if (ref) { if (seen.has(ref.n)) return; seen.add(ref.n); }
      const d = dictOf(node);
      if (!d) return;
      const inh = { ...inherited };
      for (const k of ['Resources', 'MediaBox', 'CropBox', 'Rotate']) if (d[k] !== undefined) inh[k] = d[k];
      const kids = await this.get(d.Kids);
      if (Array.isArray(kids) && !isName(d.Type, 'Page')) {
        for (const k of kids) await walk(await this.get(k), inh, isRef(k) ? k : undefined);
        return;
      }
      out.push({ ref, dict: d, resources: dictOf(await this.get(inh.Resources)) ?? {}, mediaBox: await this.box(inh.CropBox) ?? await this.box(inh.MediaBox) ?? [0, 0, 612, 792], rotate: ((Number(await this.get(inh.Rotate)) || 0) % 360 + 360) % 360 });
    };
    await walk(await this.get(catalog?.Pages), {}, isRef(catalog?.Pages) ? catalog.Pages : undefined);
    return out;
  }

  private async box(o: PdfObj | undefined): Promise<[number, number, number, number] | undefined> {
    const a = await this.get(o);
    if (!Array.isArray(a) || a.length < 4) return undefined;
    const v = await Promise.all(a.slice(0, 4).map((x) => this.get(x)));
    if (!v.every((x) => typeof x === 'number')) return undefined;
    const [x0, y0, x1, y1] = v as number[];
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  }
}

export interface PdfPage {
  ref?: PdfRef;
  dict: Record<string, PdfObj>;
  resources: Record<string, PdfObj>;
  /** CropBox o MediaBox: [x0, y0, x1, y1]. */
  mediaBox: [number, number, number, number];
  /** 0, 90, 180 o 270. */
  rotate: number;
}

// --- Contenido de las páginas -----------------------------------------------------------------

export type Matrix = [number, number, number, number, number, number];
const mul = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];

export interface DrawnImage { stream: PdfStream; ref?: PdfRef; ctm: Matrix }

export interface PageContent {
  images: DrawnImage[];
  /** Operaciones de dibujo visibles (texto, trazados, degradados, imágenes en línea) después de la última imagen. */
  paintAfterLastImage: number;
  /** Lo mismo antes de la primera imagen (fondos: quedan tapados si la imagen cubre la página). */
  paintBefore: number;
}

const PAINT_PATH = new Set(['f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'S', 's']);
const SHOW_TEXT = new Set(['Tj', 'TJ', "'", '"']);

/** Recorre el contenido de una página: qué imágenes dibuja, dónde, y qué más pinta. */
export async function pageContent(doc: PdfDocument, page: PdfPage): Promise<PageContent> {
  const result: PageContent = { images: [], paintAfterLastImage: 0, paintBefore: 0 };
  const paint = () => { if (result.images.length) result.paintAfterLastImage++; else result.paintBefore++; };
  const run = async (data: Uint8Array, resources: Record<string, PdfObj>, base: Matrix, depth: number) => {
    const xobjects = dictOf(await doc.get(resources.XObject)) ?? {};
    const lex = new Lexer(data, 0, true);
    const stack: Matrix[] = [];
    let ctm = base;
    let textMode = 0;
    const operands: PdfObj[] = [];
    for (;;) {
      let tok: PdfObj | PdfOp | undefined;
      try { tok = lex.next(); } catch { break; }
      if (tok === undefined) break;
      if (!(typeof tok === 'object' && tok !== null && !Array.isArray(tok) && (tok as PdfOp).t === 'op')) { operands.push(tok as PdfObj); continue; }
      const op = (tok as PdfOp).v;
      if (op === 'q') stack.push(ctm);
      else if (op === 'Q') ctm = stack.pop() ?? base;
      else if (op === 'cm' && operands.length >= 6) ctm = mul(operands.slice(-6).map(Number) as Matrix, ctm);
      else if (op === 'Tr' && operands.length) textMode = Number(operands[operands.length - 1]);
      else if (SHOW_TEXT.has(op)) { if (textMode !== 3 && textMode !== 7) paint(); }
      else if (PAINT_PATH.has(op) || op === 'sh') paint();
      else if (op === 'BI') {
        // Imagen en línea: se salta hasta "EI".
        const b = lex.buf;
        let i = lex.pos;
        for (; i + 2 < b.length; i++) if (b[i] === 0x45 && b[i + 1] === 0x49 && WS.has(b[i - 1]) && (i + 2 >= b.length || WS.has(b[i + 2]))) break;
        lex.pos = i + 2;
        paint();
      } else if (op === 'Do' && operands.length && depth < 6) {
        const name = operands[operands.length - 1];
        const ref = isName(name) ? xobjects[name.v] : undefined;
        const xo = await doc.get(ref);
        if (isStream(xo) && isName(xo.d.Subtype, 'Image')) {
          result.images.push({ stream: xo, ref: isRef(ref) ? ref : undefined, ctm });
          result.paintAfterLastImage = 0;
        } else if (isStream(xo) && isName(xo.d.Subtype, 'Form')) {
          const m = await doc.get(xo.d.Matrix);
          const fm: Matrix = Array.isArray(m) && m.length === 6 ? (m.map(Number) as Matrix) : [1, 0, 0, 1, 0, 0];
          try {
            await run(await doc.streamBytes(xo), dictOf(await doc.get(xo.d.Resources)) ?? resources, mul(fm, ctm), depth + 1);
          } catch { paint(); }
        }
      }
      operands.length = 0;
    }
  };
  const contents = await doc.get(page.dict.Contents);
  const streams = Array.isArray(contents) ? await Promise.all(contents.map((c) => doc.get(c))) : [contents];
  const parts: Uint8Array[] = [];
  for (const s of streams) if (isStream(s)) { try { parts.push(await doc.streamBytes(s)); } catch { /* flujo dañado */ } }
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0));
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; all[o++] = 10; }
  await run(all, page.resources, [1, 0, 0, 1, 0, 0], 0);
  return result;
}

/** Rectángulo que ocupa una imagen dibujada con la matriz `ctm` (el cuadrado unidad transformado). */
export function imageBox(ctm: Matrix): [number, number, number, number] {
  const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]);
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** Fracción de la página que cubre un rectángulo. */
export function coverage(box: [number, number, number, number], page: [number, number, number, number]): number {
  const w = Math.max(0, Math.min(box[2], page[2]) - Math.max(box[0], page[0]));
  const h = Math.max(0, Math.min(box[3], page[3]) - Math.max(box[1], page[1]));
  const area = (page[2] - page[0]) * (page[3] - page[1]);
  return area > 0 ? (w * h) / area : 0;
}

/** Destino de un marcador: índice de página (por referencia) o undefined. */
export async function outlineTargets(doc: PdfDocument, pageIndex: Map<number, number>): Promise<{ title: string; page: number; depth: number }[]> {
  const catalog = dictOf(await doc.get(doc.trailer.Root));
  const outlines = dictOf(await doc.get(catalog?.Outlines));
  if (!outlines) return [];
  const names = dictOf(await doc.get(catalog?.Names));
  const destsDict = dictOf(await doc.get(catalog?.Dests));
  const findNamed = async (key: string): Promise<PdfObj> => {
    if (destsDict?.[key] !== undefined) return doc.get(destsDict[key]);
    // Árbol de nombres /Names /Dests.
    const walk = async (node: PdfObj, depth: number): Promise<PdfObj> => {
      const d = dictOf(await doc.get(node));
      if (!d || depth > 32) return null;
      const arr = await doc.get(d.Names);
      if (Array.isArray(arr)) for (let k = 0; k + 1 < arr.length; k += 2) if (pdfText(await doc.get(arr[k])) === key) return doc.get(arr[k + 1]);
      const kids = await doc.get(d.Kids);
      if (Array.isArray(kids)) for (const kid of kids) { const r = await walk(kid, depth + 1); if (r) return r; }
      return null;
    };
    return walk(names?.Dests ?? null, 0);
  };
  const resolveDest = async (dest: PdfObj): Promise<number | undefined> => {
    let d = await doc.get(dest);
    if (isString(d) || isName(d)) d = await findNamed(isName(d) ? d.v : pdfText(d) ?? '');
    const dd = dictOf(d);
    if (dd?.D) d = await doc.get(dd.D);
    if (Array.isArray(d) && isRef(d[0])) return pageIndex.get(d[0].n);
    if (Array.isArray(d) && typeof d[0] === 'number') return d[0];
    return undefined;
  };
  const out: { title: string; page: number; depth: number }[] = [];
  const seen = new Set<number>();
  const visit = async (first: PdfObj, depth: number) => {
    let ref = first;
    while (isRef(ref) && !seen.has(ref.n) && out.length < 10000) {
      seen.add(ref.n);
      const item = dictOf(await doc.get(ref));
      if (!item) break;
      const action = dictOf(await doc.get(item.A));
      const page = await resolveDest(item.Dest ?? (isName(action?.S, 'GoTo') ? action?.D ?? null : null));
      const title = pdfText(await doc.get(item.Title))?.trim();
      if (title && page !== undefined) out.push({ title, page, depth });
      if (depth < 8) await visit(item.First ?? null, depth + 1);
      ref = item.Next ?? null;
    }
  };
  await visit(outlines.First ?? null, 0);
  return out;
}
