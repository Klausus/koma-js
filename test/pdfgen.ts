// Generador de PDF sintéticos para las pruebas del importador: índice clásico o en flujo (con
// objetos comprimidos), actualizaciones incrementales e índices rotos a propósito.
import { zlibSync } from 'fflate';

const enc = (s: string) => new TextEncoder().encode(s);

interface PdfObject { body: string; stream?: Uint8Array }

export class PdfBuilder {
  private objs: PdfObject[] = [];

  /** Añade un objeto y devuelve su número. `body` es el diccionario (sin /Length) o el valor. */
  add(body: string, stream?: Uint8Array): number {
    this.objs.push({ body, stream });
    return this.objs.length;
  }

  /** Reserva un número de objeto para rellenarlo después (referencias circulares). */
  reserve(): number {
    return this.add('null');
  }

  set(n: number, body: string, stream?: Uint8Array): void {
    this.objs[n - 1] = { body, stream };
  }

  build(opts: { root: number; info?: number; xrefStream?: boolean; version?: string; trailerExtra?: string; breakStartxref?: boolean; wrongLength?: number[] }): Uint8Array {
    const parts: Uint8Array[] = [enc(`%PDF-${opts.version ?? (opts.xrefStream ? '1.5' : '1.4')}\n%\xe2\xe3\xcf\xd3\n`)];
    let size = parts[0].length;
    const push = (b: Uint8Array) => { parts.push(b); size += b.length; };
    const offsets = new Map<number, number>();
    const inStream = new Map<number, [number, number]>(); // n → [objStm, índice]
    const objectBytes = (n: number, o: PdfObject) => {
      if (!o.stream) return enc(`${n} 0 obj\n${o.body}\nendobj\n`);
      const len = opts.wrongLength?.includes(n) ? o.stream.length + 1000 : o.stream.length;
      const dict = o.body.replace(/>>\s*$/, ` /Length ${len} >>`);
      return concat([enc(`${n} 0 obj\n${dict}\nstream\n`), o.stream, enc('\nendstream\nendobj\n')]);
    };

    if (!opts.xrefStream) {
      this.objs.forEach((o, i) => { offsets.set(i + 1, size); push(objectBytes(i + 1, o)); });
      const xrefAt = size;
      let xref = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
      for (let n = 1; n <= this.objs.length; n++) xref += `${String(offsets.get(n)).padStart(10, '0')} 00000 n \n`;
      xref += `trailer\n<< /Size ${this.objs.length + 1} /Root ${opts.root} 0 R${opts.info ? ` /Info ${opts.info} 0 R` : ''}${opts.trailerExtra ?? ''} >>\nstartxref\n${opts.breakStartxref ? xrefAt + 7 : xrefAt}\n%%EOF\n`;
      push(enc(xref));
      return concat(parts);
    }

    // PDF 1.5: objetos que no son flujos dentro de un flujo de objetos, e índice en flujo.
    const plain = this.objs.map((o, i) => ({ n: i + 1, o })).filter(({ o }) => !o.stream);
    const streams = this.objs.map((o, i) => ({ n: i + 1, o })).filter(({ o }) => o.stream);
    const objStmNum = this.objs.length + 1;
    const xrefNum = this.objs.length + 2;
    let header = '', body = '';
    plain.forEach(({ n, o }, k) => {
      header += `${n} ${body.length} `;
      body += `${o.body}\n`;
      inStream.set(n, [objStmNum, k]);
    });
    const objStm = zlibSync(enc(header + body));
    for (const { n, o } of streams) { offsets.set(n, size); push(objectBytes(n, o)); }
    offsets.set(objStmNum, size);
    push(objectBytes(objStmNum, { body: `<< /Type /ObjStm /N ${plain.length} /First ${header.length} /Filter /FlateDecode >>`, stream: objStm }));
    const xrefAt = size;
    const rows: number[][] = [[0, 0, 65535]];
    for (let n = 1; n <= xrefNum; n++) {
      if (inStream.has(n)) rows.push([2, ...inStream.get(n)!]);
      else if (n === xrefNum) rows.push([1, xrefAt, 0]);
      else rows.push([1, offsets.get(n)!, 0]);
    }
    const data = new Uint8Array(rows.length * 7);
    rows.forEach(([t, a, b], i) => {
      data[i * 7] = t;
      data.set([(a >>> 24) & 0xff, (a >>> 16) & 0xff, (a >>> 8) & 0xff, a & 0xff], i * 7 + 1);
      data.set([(b >>> 8) & 0xff, b & 0xff], i * 7 + 5);
    });
    push(objectBytes(xrefNum, {
      body: `<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] /Root ${opts.root} 0 R${opts.info ? ` /Info ${opts.info} 0 R` : ''}${opts.trailerExtra ?? ''} /Filter /FlateDecode >>`,
      stream: zlibSync(data),
    }));
    push(enc(`startxref\n${opts.breakStartxref ? xrefAt + 7 : xrefAt}\n%%EOF\n`));
    return concat(parts);
  }
}

/** Añade una actualización incremental (objetos nuevos o sustituidos) con su tabla xref y /Prev. */
export function appendUpdate(pdf: Uint8Array, objects: { n: number; body: string }[], root: number, info?: number): Uint8Array {
  const text = new TextDecoder('latin1').decode(pdf.subarray(pdf.length - 64));
  const prev = Number(/startxref\s+(\d+)/.exec(text)![1]);
  const parts: Uint8Array[] = [pdf];
  let size = pdf.length;
  const offsets: [number, number][] = [];
  for (const o of objects) {
    offsets.push([o.n, size]);
    const b = enc(`${o.n} 0 obj\n${o.body}\nendobj\n`);
    parts.push(b);
    size += b.length;
  }
  let xref = 'xref\n';
  for (const [n, off] of offsets) xref += `${n} 1\n${String(off).padStart(10, '0')} 00000 n \n`;
  const maxN = Math.max(...offsets.map((o) => o[0]));
  xref += `trailer\n<< /Size ${maxN + 1} /Root ${root} 0 R${info ? ` /Info ${info} 0 R` : ''} /Prev ${prev} >>\nstartxref\n${size}\n%%EOF\n`;
  parts.push(enc(xref));
  return concat(parts);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** JPEG mínimo (SOI, SOF0, EOI) de un tamaño dado, con relleno para identificarlo. */
export function fakeJpeg(width: number, height: number, tag = 0): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 6, 0x4b, 0x4f, tag & 0xff, 0, 0xff, 0xc0, 0, 17, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
}

/** Filas con predictor PNG (filtro 1, "sub") → datos Flate con /DecodeParms /Predictor 15. */
export function predicted(samples: Uint8Array, rowLen: number, bpp: number): Uint8Array {
  const rows = samples.length / rowLen;
  const out = new Uint8Array(rows * (rowLen + 1));
  for (let y = 0; y < rows; y++) {
    out[y * (rowLen + 1)] = 1;
    for (let i = 0; i < rowLen; i++) {
      const v = samples[y * rowLen + i], left = i >= bpp ? samples[y * rowLen + i - bpp] : 0;
      out[y * (rowLen + 1) + 1 + i] = (v - left) & 0xff;
    }
  }
  return zlibSync(out);
}

export const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

/** Texto en UTF-16BE con BOM, como cadena hexadecimal de PDF. */
export const utf16 = (s: string) => `<feff${[...s].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;
