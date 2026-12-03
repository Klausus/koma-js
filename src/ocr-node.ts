// OCR en Node: los modelos PP-OCRv5 (koma-js OCR_MODELS) con ONNX Runtime para Node (dependencia
// opcional `onnxruntime-node`). Cada modelo se descarga la primera vez de Hugging Face a una caché
// del usuario, comprobando su huella, y después funciona sin conexión. Mismo procesado de regiones
// que koma-studio (readRegion): solo cambia cómo se ejecuta el modelo.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ctcDecode } from './ocr/lines.ts';
import { OCR_MODELS, ocrModelFor, parseCharDict, type OcrModel } from './ocr/models.ts';
import { readRegion, type ReadResult, type Rgba } from './ocr/region.ts';
import { countryDictionary, DICT_FREQ_ES, type Dictionary } from './ocr/dictionaries.ts';
import { buildLexicon } from './ocr/lexicon.ts';
import type { Lexicon } from './ocr/correct.ts';
import type { Shape } from './types.ts';

/** Carpeta de caché de koma: KOMA_CACHE o la del sistema (~/Library/Caches/koma, ~/.cache/koma, %LOCALAPPDATA%\koma). */
export function komaCacheDir(): string {
  if (process.env.KOMA_CACHE) return process.env.KOMA_CACHE;
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'koma');
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'koma');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'koma');
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Descarga (si hace falta) el modelo y su lista de caracteres. Devuelve dónde están. */
export async function ensureOcrModel(model: OcrModel, onDownload?: (message: string) => void): Promise<{ onnx: string; chars: string[] }> {
  const dir = join(komaCacheDir(), 'ocr', model.id, model.revision.slice(0, 12));
  const onnx = join(dir, 'inference.onnx'), charsFile = join(dir, 'chars.json');
  const base = `https://huggingface.co/${model.repo}/resolve/${model.revision}`;
  await mkdir(dir, { recursive: true });
  if (!existsSync(onnx)) {
    onDownload?.(`Descargando el modelo de OCR «${model.label}» (${(model.size / 1e6).toFixed(1)} MB), solo la primera vez…`);
    const res = await fetch(`${base}/inference.onnx`);
    if (!res.ok) throw new Error(`No se ha podido descargar el modelo de OCR (${res.status}).`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (sha256(bytes) !== model.sha256) throw new Error(`El modelo de OCR descargado no es el esperado (huella distinta).`);
    await writeFile(`${onnx}.part`, bytes);
    await rename(`${onnx}.part`, onnx);
  }
  if (!existsSync(charsFile)) {
    const res = await fetch(`${base}/inference.yml`);
    if (!res.ok) throw new Error(`No se ha podido descargar el diccionario del modelo de OCR (${res.status}).`);
    await writeFile(charsFile, JSON.stringify(parseCharDict(await res.text())));
  }
  return { onnx, chars: JSON.parse(await readFile(charsFile, 'utf8')) as string[] };
}

export interface OcrEngine {
  model: OcrModel;
  /** Idioma para el que se abrió (BCP 47). */
  lang: string;
  /** Lee el texto de una región de la página (píxeles RGBA de la página entera). */
  read(page: Rgba, shape: Shape, lang?: string): Promise<ReadResult>;
  /** Herramienta para anotar en `source.tool` de la transcripción. */
  tool: string;
  close(): Promise<void>;
}

type Ort = typeof import('onnxruntime-node');
async function loadOrt(): Promise<Ort> {
  try {
    return await import('onnxruntime-node');
  } catch {
    throw new Error('Para el OCR en Node hace falta onnxruntime-node (npm install onnxruntime-node).');
  }
}

/** Motor de OCR para un idioma (BCP 47). Descarga el modelo la primera vez. */
export async function ocrEngine(lang: string, opts: { onDownload?: (message: string) => void } = {}): Promise<OcrEngine> {
  const model = ocrModelFor(lang);
  if (!model) throw new Error(`Aún no hay OCR para «${lang}». Hay para: ${[...new Set(OCR_MODELS.flatMap((m) => m.langs))].join(', ')}.`);
  const ort = await loadOrt();
  const { onnx, chars } = await ensureOcrModel(model, opts.onDownload);
  // Sin los avisos de carga del modelo (inicializadores sin usar).
  ort.env.logLevel = 'error';
  const session = await ort.InferenceSession.create(onnx, { graphOptimizationLevel: 'all', logSeverityLevel: 3 });
  return {
    model,
    lang,
    tool: `PP-OCRv5 ${model.id} (koma-js)`,
    read: (page, shape, l = lang) => readRegion(page, shape, async (t) => {
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', t.data, [1, 3, 48, t.width]) });
      const o = out[session.outputNames[0]];
      const [, steps, classes] = o.dims as number[];
      // El modelo añade el espacio al final del diccionario (y el vacío del CTC al principio).
      const dict = classes === chars.length + 2 ? [...chars, ' '] : chars;
      return ctcDecode(o.data as Float32Array, steps, classes, dict);
    }, l),
    close: () => session.release(),
  };
}

/** Descarga (si hace falta) los ficheros de un diccionario y devuelve su texto. */
async function dictionaryFiles(d: Dictionary, onDownload?: (message: string) => void): Promise<string[]> {
  const dir = join(komaCacheDir(), 'dict');
  await mkdir(dir, { recursive: true });
  const out: string[] = [];
  for (const f of d.files) {
    const path = join(dir, f.name);
    if (!existsSync(path)) {
      onDownload?.(`Descargando ${d.label} (${(f.size / 1e6).toFixed(1)} MB), solo la primera vez…`);
      const res = await fetch(f.url);
      if (!res.ok) throw new Error(`No se ha podido descargar ${f.name} (${res.status}).`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (sha256(bytes) !== f.sha256) throw new Error(`${f.name} descargado no es el esperado (huella distinta).`);
      await writeFile(`${path}.part`, bytes);
      await rename(`${path}.part`, path);
    }
    out.push(await readFile(path, 'utf8'));
  }
  return out;
}

const lexicons = new Map<string, Promise<Lexicon>>();
/**
 * Léxico para revisar el texto de un idioma (de momento, español: el diccionario del país de la
 * etiqueta y las palabras más usadas). Se descarga la primera vez (unos 1,4 MB) a la caché de koma.
 * `undefined` si no hay diccionario para ese idioma.
 */
export function loadLexicon(lang: string, opts: { onDownload?: (message: string) => void } = {}): Promise<Lexicon> | undefined {
  if (lang.toLowerCase().split('-')[0] !== 'es') return undefined;
  const country = countryDictionary(lang);
  let p = lexicons.get(country.id);
  if (!p) {
    p = (async () => {
      const [[aff, dic], [freq]] = await Promise.all([dictionaryFiles(country, opts.onDownload), dictionaryFiles(DICT_FREQ_ES, opts.onDownload)]);
      return buildLexicon({ aff, dic, freq });
    })();
    p.catch(() => lexicons.delete(country.id));
    lexicons.set(country.id, p);
  }
  return p;
}
