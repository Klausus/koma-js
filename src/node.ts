// Ayudas para Node.js: abrir un CBZ desde disco, con sus ficheros externos (spec §2.3).
import { open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { KomaBook, type OpenKomaOptions } from './book.ts';
import type { RandomAccessSource } from './sources.ts';

/** Fichero en disco leído por partes. Hay que cerrarlo (`close`) al terminar. */
export async function fileSource(path: string): Promise<RandomAccessSource> {
  const handle = await open(path, 'r');
  const { size } = await handle.stat();
  return {
    size,
    async read(offset, length) {
      const buf = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await handle.read(buf, done, length - done, offset + done);
        if (!bytesRead) break;
        done += bytesRead;
      }
      return done === length ? buf : buf.subarray(0, done);
    },
    close: () => handle.close(),
  };
}

/**
 * Abre un CBZ desde disco. Busca junto a él el manifiesto externo `<nombre>.koma.json`
 * y los paquetes de traducción `<nombre>.koma.<algo>.json`.
 */
export async function openKomaFile(path: string, opts: OpenKomaOptions = {}): Promise<KomaBook> {
  const dir = dirname(path);
  const base = basename(path).replace(/\.cbz$/i, '');
  const names = await readdir(dir);
  const manifestName = `${base}.koma.json`;
  const sidecarManifest = opts.sidecarManifest ?? (names.includes(manifestName) ? await readFile(join(dir, manifestName)) : undefined);
  const packs = names.filter((n) => n.startsWith(`${base}.koma.`) && n.endsWith('.json') && n !== manifestName).sort();
  const sidecarTranslations = opts.sidecarTranslations ?? (await Promise.all(packs.map((n) => readFile(join(dir, n)))));
  const source = await fileSource(path);
  try {
    return await KomaBook.open(source, { ...opts, sidecarManifest, sidecarTranslations });
  } catch (e) {
    await source.close?.();
    throw e;
  }
}
