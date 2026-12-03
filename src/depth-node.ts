// Profundidad en Node (extensión depth, spec §10.1): Depth Anything V2 Small (koma-js DEPTH_MODELS) con
// ONNX Runtime para Node (dependencia opcional `onnxruntime-node`). El modelo se descarga la primera vez
// de Hugging Face a la caché de koma, comprobando su huella, y después funciona sin conexión. Mismo
// cálculo que koma-studio (estimateDepth, viñeta a viñeta): solo cambia cómo se ejecuta el modelo.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { checkDepthOutput, encodeDepthPng, estimateDepth, type PageDepthInput } from './depth.ts';
import { depthModel, type DepthModel, type DepthPrecision } from './depth-models.ts';
import { komaCacheDir } from './ocr-node.ts';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Descarga (si hace falta) un modelo de profundidad. Devuelve su ruta. */
export async function ensureDepthModel(model: DepthModel, onDownload?: (message: string) => void): Promise<string> {
  const dir = join(komaCacheDir(), 'depth', model.precision, model.revision.slice(0, 12));
  const path = join(dir, 'model.onnx');
  if (existsSync(path)) return path;
  await mkdir(dir, { recursive: true });
  onDownload?.(`Descargando el modelo de profundidad «${model.label}» (${(model.size / 1e6).toFixed(0)} MB), solo la primera vez…`);
  const res = await fetch(`https://huggingface.co/${model.repo}/resolve/${model.revision}/${model.file}`);
  if (!res.ok) throw new Error(`No se ha podido descargar el modelo de profundidad (${res.status}).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256(bytes) !== model.sha256) throw new Error('El modelo de profundidad descargado no es el esperado (huella distinta).');
  await writeFile(`${path}.part`, bytes);
  await rename(`${path}.part`, path);
  return path;
}

export interface DepthEngine {
  model: DepthModel;
  /** Calcula el mapa de una página: PNG gris (spec §10.1) y su tamaño. */
  estimate(input: PageDepthInput, opts?: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<{ png: Uint8Array; width: number; height: number }>;
  close(): Promise<void>;
}

/**
 * Motor de profundidad en la CPU. Por defecto, el modelo int8 (27 MB), el que mejor va en la CPU y da
 * mapas prácticamente iguales al fp32. Descarga el modelo la primera vez.
 */
export async function depthEngine(opts: { precision?: DepthPrecision; onDownload?: (message: string) => void } = {}): Promise<DepthEngine> {
  const model = depthModel(opts.precision ?? 'int8');
  let ort: typeof import('onnxruntime-node');
  try {
    ort = await import('onnxruntime-node');
  } catch {
    throw new Error('Para calcular la profundidad en Node hace falta onnxruntime-node (npm install onnxruntime-node).');
  }
  const path = await ensureDepthModel(model, opts.onDownload);
  ort.env.logLevel = 'error';
  const session = await ort.InferenceSession.create(await readFile(path), {
    // El modelo fp16 no admite todas las optimizaciones del grafo.
    graphOptimizationLevel: model.precision === 'fp16' ? 'basic' : 'all',
    logSeverityLevel: 3,
  });
  return {
    model,
    async estimate(input, o = {}) {
      const map = await estimateDepth(input, async (t) => {
        const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', t.data, [1, 3, t.height, t.width]) });
        const data = out[session.outputNames[0]].data as Float32Array;
        checkDepthOutput(data);
        return data;
      }, o);
      return { png: encodeDepthPng(map), width: map.width, height: map.height };
    },
    close: () => session.release(),
  };
}
