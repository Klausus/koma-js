// Escritura de CBZ en streaming: koma.json primero (spec §2.1), imágenes sin recomprimir,
// y un fichero cada vez, sin tener el archivo entero en memoria.
import { strToU8, Zip, ZipDeflate, ZipPassThrough } from 'fflate';
import type { InputFile } from './import.ts';
import type { Manifest } from './types.ts';

/** Recibe los trozos del ZIP en orden. */
export type Sink = (chunk: Uint8Array) => void | Promise<void>;

const ALREADY_COMPRESSED = /\.(jpe?g|png|webp|gif|avif|jxl|zip|cbz|mp3|ogg|opus|m4a)$/i;

/**
 * Escribe un CBZ: koma.json (y los JSON extra, p. ej. traducciones) y después los ficheros.
 * Las imágenes y otros ficheros ya comprimidos se guardan sin recomprimir.
 */
export async function writeCbz(
  manifest: Manifest,
  files: InputFile[],
  sink: Sink,
  extra: { name: string; data: unknown }[] = [],
): Promise<void> {
  const queue: Uint8Array[] = [];
  let failure: Error | null = null;
  const zip = new Zip((err, data) => {
    if (err) failure = err;
    else queue.push(data);
  });
  const flush = async () => {
    while (queue.length) await sink(queue.shift()!);
    if (failure) throw failure;
  };
  const add = async (name: string, bytes: Uint8Array) => {
    const entry = ALREADY_COMPRESSED.test(name) ? new ZipPassThrough(name) : new ZipDeflate(name, { level: 6 });
    zip.add(entry);
    entry.push(bytes, true);
    await flush();
  };

  const json = (v: unknown) => strToU8(JSON.stringify(v, null, 2) + '\n');
  await add('koma.json', json(manifest));
  for (const e of extra) await add(e.name, json(e.data));
  const written = new Set(['koma.json', ...extra.map((e) => e.name)]);
  for (const f of files) {
    if (written.has(f.name)) continue;
    await add(f.name, await f.read());
  }
  zip.end();
  await flush();
}

/** Escribe el CBZ en memoria (útil en el navegador o para archivos pequeños). */
export async function writeCbzBytes(manifest: Manifest, files: InputFile[], extra?: { name: string; data: unknown }[]): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  await writeCbz(manifest, files, (c) => { chunks.push(c); }, extra);
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}
