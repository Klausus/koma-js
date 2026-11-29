// Ayudas para Node.js: abrir un CBZ desde disco, con sus ficheros externos (spec §2.3).
import { open, readdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { KomaBook, type OpenKomaOptions } from './book.ts';
import type { RandomAccessSource } from './sources.ts';
import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { importImages, ImportError, type ImportOptions, type ImportResult, type InputFile } from './import.ts';
import { writeCbz, type Sink } from './write.ts';
import type { Manifest } from './types.ts';
import { ZipReader } from './zip.ts';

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

// --- Importación desde disco -------------------------------------------------------------
const run = promisify(execFile);

async function walkFiles(dir: string): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const visit = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await visit(full);
      else if (e.isFile()) out.push({ name: relative(dir, full).split(sep).join('/'), read: async () => new Uint8Array(await readFile(full)) });
    }
  };
  await visit(dir);
  return out;
}

/**
 * Extrae un CBR (RAR) en una carpeta. Usa bsdtar (libarchive, licencia BSD) si está disponible;
 * si no, 7-Zip o unrar. El CBR solo es una entrada: el resultado de importar siempre es un CBZ.
 */
export async function extractRar(path: string, dest: string): Promise<string> {
  const attempts: [string, string[]][] = [
    ['bsdtar', ['-xf', path, '-C', dest]],
    ['tar', ['-xf', path, '-C', dest]], // en macOS y BSD, tar es bsdtar
    ['7zz', ['x', '-y', `-o${dest}`, path]],
    ['7z', ['x', '-y', `-o${dest}`, path]],
    ['unrar', ['x', '-o+', '-y', path, dest + sep]],
  ];
  const errors: string[] = [];
  for (const [cmd, args] of attempts) {
    try {
      if (cmd === 'tar') {
        const { stdout } = await run('tar', ['--version']);
        if (!/libarchive/i.test(stdout)) continue; // GNU tar no lee RAR
      }
      await run(cmd, args, { maxBuffer: 16 * 1024 * 1024 });
      return cmd;
    } catch (e) {
      const err = e as NodeJS.ErrnoException & { stderr?: string };
      if (err.code !== 'ENOENT') errors.push(`${cmd}: ${(err.stderr || err.message).trim().split('\n')[0]}`);
    }
  }
  throw new ImportError(errors.length
    ? `No se pudo extraer el CBR (${errors.join('; ')}).`
    : 'Para importar CBR hace falta bsdtar (libarchive), 7-Zip o unrar.');
}

export interface PathImport extends ImportResult {
  /** Libera lo que haya abierto la importación (ficheros, carpetas temporales). */
  close(): Promise<void>;
}

/** Importa una carpeta de imágenes, un CBZ o un CBR sin koma.json. */
export async function importPath(path: string, opts: ImportOptions = {}): Promise<PathImport> {
  if ((await stat(path)).isDirectory()) {
    return { ...(await importImages(await walkFiles(path), opts)), close: async () => {} };
  }
  if (/\.cbr$/i.test(path) || /\.rar$/i.test(path)) {
    const dir = await mkdtemp(join(tmpdir(), 'koma-cbr-'));
    const close = () => rm(dir, { recursive: true, force: true });
    try {
      await extractRar(path, dir);
      return { ...(await importImages(await walkFiles(dir), opts)), close };
    } catch (e) {
      await close();
      throw e;
    }
  }
  const source = await fileSource(path);
  const close = async () => { await source.close?.(); };
  try {
    const zip = await ZipReader.open(source);
    const files = zip.names().map((name) => ({ name, read: () => zip.read(name) }));
    return { ...(await importImages(files, opts)), close };
  } catch (e) {
    await close();
    throw e;
  }
}

/** Escribe un CBZ en disco en streaming. */
export async function writeCbzFile(path: string, manifest: Manifest, files: InputFile[], extra?: { name: string; data: unknown }[]): Promise<void> {
  const out = createWriteStream(path);
  const sink: Sink = (chunk) => new Promise<void>((res, rej) => out.write(chunk, (err) => (err ? rej(err) : res())));
  try {
    await writeCbz(manifest, files, sink, extra);
  } finally {
    await new Promise<void>((res) => out.end(res));
  }
}
