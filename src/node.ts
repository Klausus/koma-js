// Ayudas para Node.js: abrir un CBZ desde disco, con sus ficheros externos (spec §2.3).
import { open, readdir, readFile, writeFile } from 'node:fs/promises';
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
import { encodeJpeg } from './jpeg.ts';
import { imageInfo } from './imagesize.ts';
import { decodePng, type Decoder } from './pixels.ts';
import { importWebtoon, type WebtoonOptions } from './webtoon.ts';
import { importAcbf } from './acbf.ts';
import { findDivinaManifest, importDivina } from './divina.ts';
import { importMokuro } from './mokuro.ts';
import { importPanelReader, isPanelReaderJson } from './panelreader.ts';
import { importEpub, isEpub } from './epub.ts';
import { importPdf } from './pdfimport.ts';
import { encodePng } from './png.ts';
import { transformImages, type Encoder, type ImageFormat, type TransformOptions, type TransformResult } from './transform.ts';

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

/** Los primeros `n` bytes de un fichero (menos si es más corto). */
async function readFileHead(path: string, n: number): Promise<Uint8Array> {
  const fh = await open(path, 'r');
  try {
    const buf = new Uint8Array(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

async function walkFiles(dir: string): Promise<InputFile[]> {
  const out: InputFile[] = [];
  const visit = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const full = join(d, e.name);
      if (e.isDirectory()) await visit(full);
      else if (e.isFile()) out.push({ name: relative(dir, full).split(sep).join('/'), read: async () => new Uint8Array(await readFile(full)), readHead: (n) => readFileHead(full, n) });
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
    return { files: zip.names().map((name) => ({ name, read: () => zip.read(name), readHead: (n: number) => zip.readHead(name, n) })), close: async () => { await source.close?.(); } };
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
 * con su .mokuro al lado, se importan las regiones de texto y la transcripción de Mokuro. Si tiene un
 * JSON de PanelReader al lado (<nombre>.json), se importan sus viñetas. Un EPUB (o KEPUB) de cómic se
 * importa con sus páginas, sentido de lectura, dobles páginas, índice y metadatos.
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
  // PDF: páginas-imagen extraídas sin recomprimir; el resto, renderizado con un programa del sistema.
  if (/\.pdf$/i.test(path)) {
    const source = await fileSource(path);
    try {
      const result = await importPdf(source, { ...opts, render: (k, dpi) => renderPdfPage(path, k, dpi), convert: convertToPng });
      return { ...result, close: async () => { await source.close?.(); } };
    } catch (e) {
      await source.close?.();
      throw e;
    }
  }
  // Mokuro: <volumen>.mokuro junto a la carpeta <volumen>/ o a <volumen>.cbz. Se acepta cualquiera de los dos.
  const mokuro = await findMokuroPair(path);
  if (mokuro) {
    const data = JSON.parse(await readFile(mokuro.file, 'utf8'));
    return withInput(mokuro.volume, (files) => importMokuro(files, data, opts));
  }
  // PanelReader: <libro>.json junto al CBZ/CBR/carpeta (o el propio JSON).
  const pr = await findPanelReaderPair(path);
  if (pr) {
    const data = JSON.parse(await readFile(pr.file, 'utf8'));
    const dir = dirname(pr.file);
    const loadJson = async (name: string) => {
      const full = join(dir, name);
      if (relative(dir, full).startsWith('..')) throw new Error('Ruta fuera de la carpeta del JSON.');
      return JSON.parse(await readFile(full, 'utf8'));
    };
    return withInput(pr.book, (files) => importPanelReader(files, data, { ...opts, loadJson }));
  }
  // manifest.json de Divina suelto: se importa su carpeta.
  if (/(^|[\\/])manifest\.json$/i.test(path)) path = dirname(path);
  return withInput(path, async (files) => {
    if (files.some((f) => /\.acbf$/i.test(f.name))) return importAcbf(files, opts);
    if (isEpub(files)) return importEpub(files, opts);
    if (await findDivinaManifest(files)) return importDivina(files, opts);
    return importImages(files, opts);
  });
}

/**
 * PanelReader: si `path` es un cómic (CBZ, CBR, ZIP o carpeta) con `<nombre>.json` de PanelReader al
 * lado (o en `panel_result/`, donde lo dejan sus scripts), o el propio JSON con el cómic al lado.
 */
export async function findPanelReaderPair(path: string): Promise<{ file: string; book: string } | undefined> {
  const exists = async (p: string) => { try { await stat(p); return true; } catch { return false; } };
  const isPr = async (p: string) => { try { return isPanelReaderJson(JSON.parse(await readFile(p, 'utf8'))); } catch { return false; } };
  const trimmed = path.replace(/[\\/]+$/, '');
  if (/\.json$/i.test(trimmed)) {
    if (/(^|[\\/])manifest\.json$/i.test(trimmed) || /\.koma(\.[^./\\]+)?\.json$/i.test(trimmed) || !(await isPr(trimmed))) return undefined;
    const stem = trimmed.slice(0, -'.json'.length);
    const roots = [stem, join(dirname(dirname(trimmed)), basename(stem))]; // junto al JSON, o un nivel arriba si está en panel_result/
    for (const r of roots) for (const ext of ['.cbz', '.cbr', '.zip', '.rar', '']) if (await exists(r + ext)) return { file: trimmed, book: r + ext };
    throw new ImportError(`No se encuentra el cómic de «${basename(trimmed)}»: falta «${basename(stem)}.cbz» (o .cbr, o la carpeta) a su lado.`);
  }
  const stem = trimmed.replace(/\.(cbz|cbr|zip|rar)$/i, '');
  for (const file of [`${stem}.json`, join(dirname(stem), 'panel_result', `${basename(stem)}.json`)]) {
    if (await exists(file) && await isPr(file)) return { file, book: trimmed };
  }
  return undefined;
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

// --- Conversión temporal a PNG (WebP, GIF...) -------------------------------------------------

/**
 * Programas del sistema que convierten una imagen a PNG de 8 bits sin entrelazar (lo que lee
 * decodePng). Solo se usa para analizar: el CBZ guarda siempre la imagen original.
 * - macOS: sips (incluido en el sistema).
 * - Windows: PowerShell con WIC (incluido; WebP necesita la extensión de imágenes WebP de Windows).
 * - Cualquier sistema: dwebp (libwebp), ImageMagick o ffmpeg, si están instalados.
 * Las rutas van por variables de entorno o como argumentos, nunca dentro de un script.
 */
const WIC_SCRIPT = [
  'Add-Type -AssemblyName PresentationCore',
  '$s = [IO.File]::OpenRead($env:KOMA_IN)',
  'try {',
  "  $d = [Windows.Media.Imaging.BitmapDecoder]::Create($s, 'PreservePixelFormat', 'OnLoad')",
  '  $c = New-Object Windows.Media.Imaging.FormatConvertedBitmap($d.Frames[0], [Windows.Media.PixelFormats]::Bgra32, $null, 0)',
  '  $e = New-Object Windows.Media.Imaging.PngBitmapEncoder',
  "  $e.Interlace = 'Off'",
  '  $e.Frames.Add([Windows.Media.Imaging.BitmapFrame]::Create($c))',
  '  $o = [IO.File]::Create($env:KOMA_OUT)',
  '  try { $e.Save($o) } finally { $o.Close() }',
  '} finally { $s.Close() }',
].join('; ');

interface Converter { name: string; platform?: NodeJS.Platform; formats?: string[]; run(inp: string, out: string): Promise<unknown> }
const CONVERTERS: Converter[] = [
  { name: 'sips', platform: 'darwin', run: (i, o) => run('sips', ['-s', 'format', 'png', i, '--out', o]) },
  {
    name: 'powershell', platform: 'win32',
    run: (i, o) => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIC_SCRIPT], { env: { ...process.env, KOMA_IN: i, KOMA_OUT: o }, windowsHide: true }),
  },
  { name: 'dwebp', formats: ['webp'], run: (i, o) => run('dwebp', ['-quiet', i, '-png', '-o', o]) },
  { name: 'magick', run: (i, o) => run('magick', [`${i}[0]`, '-depth', '8', '-interlace', 'none', `PNG32:${o}`]) },
  { name: 'convert', platform: undefined, run: (i, o) => run('convert', [`${i}[0]`, '-depth', '8', '-interlace', 'none', `PNG32:${o}`]) },
  { name: 'ffmpeg', run: (i, o) => run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', i, '-frames:v', '1', '-pix_fmt', 'rgba', o]) },
];
// En Windows, "convert" es otro programa del sistema (convierte discos): no se usa.
const usable = (c: Converter, ext: string) =>
  (!c.platform || c.platform === process.platform) && (!c.formats || c.formats.includes(ext)) && !(c.name === 'convert' && process.platform === 'win32');

/** Último programa que funcionó para cada formato (null: ninguno), para no reintentar en cada tramo. */
const converterFor = new Map<string, Converter | null>();

/**
 * Convierte una imagen a PNG con un programa del sistema, en una carpeta temporal que se borra al
 * terminar. Devuelve los bytes del PNG, o undefined si no hay ningún programa que lo consiga.
 */
export async function convertToPng(bytes: Uint8Array, ext: string): Promise<Uint8Array | undefined> {
  ext = ext.toLowerCase().replace(/^\./, '');
  const known = converterFor.get(ext);
  if (known === null) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'koma-img-'));
  try {
    const inp = join(dir, `in.${ext}`), out = join(dir, 'out.png');
    await writeFile(inp, bytes);
    for (const c of known ? [known] : CONVERTERS.filter((c) => usable(c, ext))) {
      try {
        await rm(out, { force: true });
        await c.run(inp, out);
        const png = new Uint8Array(await readFile(out));
        // Lo que lee decodePng: PNG de 8 bits por canal y sin entrelazar.
        if (!(png.length > 33 && png[0] === 0x89 && png[1] === 0x50 && png[24] === 8 && png[28] === 0)) continue;
        converterFor.set(ext, c);
        return png;
      } catch {
        if (known) return undefined; // este fichero falla con el programa que funcionaba: no es del formato
      }
    }
    converterFor.set(ext, null);
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- Renderizado de páginas de PDF ------------------------------------------------------------

/** macOS: PDFKit desde JavaScript for Automation (incluido en el sistema). */
const PDFKIT_SCRIPT = `ObjC.import('PDFKit'); ObjC.import('AppKit');
function run(argv) {
  const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (doc.isNil()) return 'ERR';
  const page = doc.pageAtIndex(Number(argv[1]));
  if (page.isNil()) return 'ERR';
  const box = page.boundsForBox($.kPDFDisplayBoxCropBox);
  const scale = Number(argv[2]) / 72, rot = page.rotation % 180 !== 0;
  const w = Math.round((rot ? box.size.height : box.size.width) * scale), h = Math.round((rot ? box.size.width : box.size.height) * scale);
  const img = page.thumbnailOfSizeForBox($.NSMakeSize(w, h), $.kPDFDisplayBoxCropBox);
  const rep = $.NSBitmapImageRep.imageRepWithData(img.TIFFRepresentation);
  rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $({})).writeToFileAtomically(argv[3], true);
  return 'OK';
}`;

interface PdfRenderer { name: string; platform?: NodeJS.Platform; run(pdf: string, page: number, dpi: number, out: string, dir: string): Promise<unknown> }
const PDF_RENDERERS: PdfRenderer[] = [
  {
    name: 'pdfkit', platform: 'darwin',
    run: async (pdf, page, dpi, out, dir) => {
      const script = join(dir, 'render.js');
      await writeFile(script, PDFKIT_SCRIPT);
      const { stdout } = await run('osascript', ['-l', 'JavaScript', script, pdf, String(page), String(dpi), out]);
      if (!stdout.startsWith('OK')) throw new Error('PDFKit no pudo renderizar la página.');
    },
  },
  { name: 'pdftoppm', run: (pdf, page, dpi, out) => run('pdftoppm', ['-q', '-f', String(page + 1), '-l', String(page + 1), '-r', String(dpi), '-png', '-singlefile', pdf, out.replace(/\.png$/, '')]) },
  { name: 'mutool', run: (pdf, page, dpi, out) => run('mutool', ['draw', '-q', '-r', String(dpi), '-o', out, pdf, String(page + 1)]) },
  ...['gs', 'gswin64c', 'gswin32c'].map((cmd): PdfRenderer => ({
    name: cmd,
    run: (pdf, page, dpi, out) => run(cmd, ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=png16m', `-r${dpi}`, `-dFirstPage=${page + 1}`, `-dLastPage=${page + 1}`, `-sOutputFile=${out}`, pdf]),
  })),
];
let pdfRenderer: PdfRenderer | null | undefined;

/**
 * Renderiza una página de un PDF (índice desde 0) a PNG con el primer programa disponible:
 * PDFKit en macOS (incluido), o pdftoppm (Poppler), mutool (MuPDF) o Ghostscript en cualquier sistema.
 */
export async function renderPdfPage(pdf: string, page: number, dpi: number): Promise<Uint8Array | undefined> {
  if (pdfRenderer === null) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'koma-pdf-'));
  try {
    const out = join(dir, 'page.png');
    for (const r of pdfRenderer ? [pdfRenderer] : PDF_RENDERERS.filter((r) => !r.platform || r.platform === process.platform)) {
      try {
        await rm(out, { force: true });
        await r.run(pdf, page, dpi, out, dir);
        const png = new Uint8Array(await readFile(out));
        if (imageInfo(png)?.mediaType !== 'image/png') continue;
        pdfRenderer = r;
        return png;
      } catch {
        if (pdfRenderer) return undefined;
      }
    }
    pdfRenderer = null;
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// --- Codificación (transformación de imágenes) -------------------------------------------------

/** Programas que codifican WebP a partir de un PNG: cwebp (libwebp), ImageMagick o ffmpeg con libwebp. */
const WEBP_ENCODERS: { name: string; probe: () => Promise<boolean>; run(inp: string, out: string, q: number): Promise<unknown> }[] = [
  { name: 'cwebp', probe: async () => !!(await run('cwebp', ['-version'])), run: (i, o, q) => run('cwebp', ['-quiet', '-q', String(q), '-m', '4', i, '-o', o]) },
  { name: 'magick', probe: async () => /webp/i.test((await run('magick', ['-list', 'format'])).stdout), run: (i, o, q) => run('magick', [i, '-quality', String(q), `WEBP:${o}`]) },
  {
    name: 'convert', probe: async () => process.platform !== 'win32' && /webp/i.test((await run('convert', ['-list', 'format'])).stdout),
    run: (i, o, q) => run('convert', [i, '-quality', String(q), `WEBP:${o}`]),
  },
  { name: 'ffmpeg', probe: async () => /libwebp/.test((await run('ffmpeg', ['-hide_banner', '-encoders'])).stdout), run: (i, o, q) => run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', i, '-c:v', 'libwebp', '-quality', String(q), o]) },
];
let webpEncoder: (typeof WEBP_ENCODERS)[number] | null | undefined;

/** ¿Hay en el sistema un programa para codificar WebP? (se comprueba una vez). */
export async function findWebpEncoder(): Promise<string | undefined> {
  if (webpEncoder === undefined) {
    webpEncoder = null;
    for (const e of WEBP_ENCODERS) {
      try { if (await e.probe()) { webpEncoder = e; break; } } catch { /* no está */ }
    }
  }
  return webpEncoder?.name;
}

/**
 * Codificador para Node: JPEG y PNG propios, y WebP con un programa del sistema
 * (a partir de un PNG temporal sin pérdida).
 */
export const nodeEncoder: Encoder = async (px, format, quality, grayscale) => {
  if (format === 'png') return encodePng(px, grayscale);
  // JPEG propio: 4:2:0 y Huffman optimizado (jpeg-js, sin submuestreo, ocupa un 20 % más).
  if (format === 'jpeg') return encodeJpeg(px, { quality, gray: grayscale });
  if (!(await findWebpEncoder())) return undefined;
  const dir = await mkdtemp(join(tmpdir(), 'koma-webp-'));
  try {
    const inp = join(dir, 'in.png'), out = join(dir, 'out.webp');
    await writeFile(inp, encodePng(px, grayscale));
    await webpEncoder!.run(inp, out, quality);
    const bytes = new Uint8Array(await readFile(out));
    return imageInfo(bytes)?.mediaType === 'image/webp' ? bytes : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

/** Transforma las imágenes de un resultado de importación con los codificadores de Node. */
export function transformPath(result: PathImport, opts: Omit<TransformOptions, 'decode' | 'encode' | 'canEncode'>): Promise<TransformResult & PathImport> {
  return transformImages(result, {
    ...opts,
    decode: nodeDecoder,
    encode: nodeEncoder,
    canEncode: async (f: ImageFormat) => f !== 'webp' || !!(await findWebpEncoder()),
  }).then((r) => ({ ...r, close: result.close }));
}

/**
 * Decodificador para Node: PNG (propio) y JPEG (jpeg-js), con límites de tamaño. WebP, GIF y otros
 * formatos se convierten a un PNG temporal con un programa del sistema (convertToPng).
 */
export const nodeDecoder: Decoder = async (bytes) => {
  const type = imageInfo(bytes)?.mediaType;
  if (type === 'image/png') {
    // PNG de 16 bits o entrelazados: los convierte un programa del sistema.
    const px = decodePng(bytes);
    if (px) return px;
    const png = await convertToPng(bytes, 'png');
    return png ? decodePng(png) : undefined;
  }
  if (type === 'image/jpeg') {
    const img = jpeg.decode(bytes, { useTArray: true, formatAsRGBA: true, maxResolutionInMP: 200, maxMemoryUsageInMB: 1024 });
    return { width: img.width, height: img.height, data: img.data };
  }
  const ext = type?.split('/')[1];
  if (!ext) return undefined;
  const png = await convertToPng(bytes, ext);
  return png ? decodePng(png) : undefined;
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

export { ensureOcrModel, komaCacheDir, loadLexicon, ocrEngine } from './ocr-node.ts';
export type { OcrEngine } from './ocr-node.ts';
export { depthEngine, detectNodeDepthDevice, ensureDepthModel } from './depth-node.ts';
export { ensureTextDetModel, textDetEngine } from './textdet-node.ts';
export type { TextDetDevice, TextDetEngine } from './textdet-node.ts';
export type { DepthEngine } from './depth-node.ts';
export {
  addTranslation, clearDepth, computeDepth, depthState, detectPanelsIn, detectTextsIn, ocrTexts, openWorkspace, pagePixels, recutStrip,
  reviewTranslation, saveWorkspace, transcription,
} from './workspace.ts';
export type { OcrResult, RecutStripResult, Workspace } from './workspace.ts';
