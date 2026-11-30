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
import { writeCbz, type Sink, type WriteOptions } from './write.ts';
import type { Manifest } from './types.ts';
import { ZipReader } from './zip.ts';
import jpeg from 'jpeg-js';
import { imageInfo } from './imagesize.ts';
import { decodePng, type Decoder } from './pixels.ts';
import { importWebtoon, type WebtoonOptions } from './webtoon.ts';
import { importAcbf } from './acbf.ts';
import { findDivinaManifest, importDivina } from './divina.ts';
import { importMokuro } from './mokuro.ts';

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

/** Abre la entrada de una importación: carpeta, CBZ o CBR (que se extrae a una carpeta temporal). */
export async function openInput(path: string): Promise<{ files: InputFile[]; close(): Promise<void> }> {
  if ((await stat(path)).isDirectory()) return { files: await walkFiles(path), close: async () => {} };
  if (/\.(cbr|rar)$/i.test(path)) {
    const dir = await mkdtemp(join(tmpdir(), 'koma-cbr-'));
    const close = () => rm(dir, { recursive: true, force: true });
    try {
      await extractRar(path, dir);
      return { files: await walkFiles(dir), close };
    } catch (e) {
      await close();
      throw e;
    }
  }
  const source = await fileSource(path);
  try {
    const zip = await ZipReader.open(source);
    return { files: zip.names().map((name) => ({ name, read: () => zip.read(name) })), close: async () => { await source.close?.(); } };
  } catch (e) {
    await source.close?.();
    throw e;
  }
}

async function withInput(path: string, fn: (files: InputFile[]) => Promise<ImportResult>): Promise<PathImport> {
  const input = await openInput(path);
  try {
    return { ...(await fn(input.files)), close: input.close };
  } catch (e) {
    await input.close();
    throw e;
  }
}

/**
 * Importa una carpeta de imágenes, un CBZ o un CBR sin koma.json (cómic o manga, por páginas).
 * Si contiene un libro ACBF (.acbf) o una publicación Divina (manifest.json), o la ruta es un .acbf,
 * un .divina o un manifest.json, se importa con sus viñetas y textos. Si es un .mokuro, o un volumen
 * con su .mokuro al lado, se importan las regiones de texto y la transcripción de Mokuro.
 */
export async function importPath(path: string, opts: ImportOptions = {}): Promise<PathImport> {
  if (/\.acbf$/i.test(path)) {
    // .acbf suelto: el documento y las imágenes que referencia junto a él.
    const dir = dirname(path);
    const xml = await readFile(path, 'utf8');
    const hrefs = [...xml.matchAll(/href\s*=\s*"([^"#][^"]*)"/g)].map((m) => decodeURIComponent(m[1])).filter((h) => !/^[a-z][a-z0-9+.-]*:/i.test(h));
    const files: InputFile[] = [{ name: basename(path), read: async () => new Uint8Array(await readFile(path)) }];
    for (const h of new Set(hrefs)) {
      const full = join(dir, h);
      if (relative(dir, full).startsWith('..')) continue;
      try { if ((await stat(full)).isFile()) files.push({ name: h, read: async () => new Uint8Array(await readFile(full)) }); } catch { /* falta: lo avisa el importador */ }
    }
    return { ...(await importAcbf(files, opts)), close: async () => {} };
  }
  // Mokuro: <volumen>.mokuro junto a la carpeta <volumen>/ o a <volumen>.cbz. Se acepta cualquiera de los dos.
  const mokuro = await findMokuroPair(path);
  if (mokuro) {
    const data = JSON.parse(await readFile(mokuro.file, 'utf8'));
    return withInput(mokuro.volume, (files) => importMokuro(files, data, opts));
  }
  // manifest.json de Divina suelto: se importa su carpeta.
  if (/(^|[\\/])manifest\.json$/i.test(path)) path = dirname(path);
  return withInput(path, async (files) => {
    if (files.some((f) => /\.acbf$/i.test(f.name))) return importAcbf(files, opts);
    if (await findDivinaManifest(files)) return importDivina(files, opts);
    return importImages(files, opts);
  });
}

/** Si `path` es un .mokuro o un volumen con su .mokuro al lado, devuelve ambos. */
export async function findMokuroPair(path: string): Promise<{ file: string; volume: string } | undefined> {
  const exists = async (p: string) => { try { await stat(p); return true; } catch { return false; } };
  const trimmed = path.replace(/[\\/]+$/, '');
  if (/\.mokuro$/i.test(trimmed)) {
    const stem = trimmed.slice(0, -'.mokuro'.length);
    for (const v of [stem, `${stem}.cbz`, `${stem}.zip`]) if (await exists(v)) return { file: trimmed, volume: v };
    throw new ImportError(`No se encuentra el volumen de «${basename(trimmed)}»: falta la carpeta o el CBZ «${basename(stem)}» a su lado.`);
  }
  const file = `${trimmed.replace(/\.(cbz|zip)$/i, '')}.mokuro`;
  return (await exists(file)) ? { file, volume: trimmed } : undefined;
}

/** Decodificador para Node: PNG (propio) y JPEG (jpeg-js), con límites de tamaño. */
export const nodeDecoder: Decoder = (bytes) => {
  const type = imageInfo(bytes)?.mediaType;
  if (type === 'image/png') return decodePng(bytes);
  if (type === 'image/jpeg') {
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 200, maxMemoryUsageInMB: 1024 });
    return { width: img.width, height: img.height, data: img.data };
  }
  return undefined;
};

/**
 * Importa una tira vertical (webtoon): tramos intactos, layout "scrolled" y viñetas detectadas.
 * Con `panels: false` no se detectan viñetas.
 */
export function importWebtoonPath(path: string, opts: WebtoonOptions & { panels?: boolean } = {}): Promise<PathImport> {
  const { panels = true, ...rest } = opts;
  const decode = panels ? (rest.decode ?? nodeDecoder) : undefined;
  return withInput(path, (files) => importWebtoon(files, { ...rest, decode }));
}

/** Escribe un CBZ en disco en streaming. */
export async function writeCbzFile(path: string, manifest: Manifest, files: InputFile[], extra?: { name: string; data: unknown }[], opts?: WriteOptions): Promise<void> {
  const out = createWriteStream(path);
  const sink: Sink = (chunk) => new Promise<void>((res, rej) => out.write(chunk, (err) => (err ? rej(err) : res())));
  try {
    await writeCbz(manifest, files, sink, extra, opts);
  } finally {
    await new Promise<void>((res) => out.end(res));
  }
}
