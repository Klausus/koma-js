// Profundidad en Node (extensión depth, spec §10.1): Depth Anything V2 Small (koma-js DEPTH_MODELS) con
// ONNX Runtime para Node (dependencia opcional `onnxruntime-node`), en la GPU si ONNX Runtime la ofrece
// en este sistema (WebGPU, DirectML o CUDA) o en la CPU (depth-device.ts elige). El modelo se descarga la primera vez
// de Hugging Face a la caché de koma, comprobando su huella, y después funciona sin conexión. Mismo
// cálculo que koma-studio (estimateDepth, viñeta a viñeta): solo cambia cómo se ejecuta el modelo.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { join } from 'node:path';
import { checkDepthOutput, encodeDepthPng, estimateDepth, type PageDepthInput } from './depth.ts';
import { chooseDepthBackend, depthBackends, depthPrecisionFor, type DepthBackend, type DepthDevice, type DepthMode } from './depth-device.ts';
import { depthModel, type DepthModel } from './depth-models.ts';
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
  /** Vía con la que se está calculando (puede cambiar si la GPU falla). */
  readonly backend: DepthBackend;
  /** Modelo que se está usando. */
  readonly model: DepthModel;
  /** Calcula el mapa de una página: PNG gris (spec §10.1) y su tamaño. */
  estimate(input: PageDepthInput, opts?: { signal?: AbortSignal; onProgress?: (done: number, total: number) => void }): Promise<{ png: Uint8Array; width: number; height: number }>;
  close(): Promise<void>;
}

type Ort = typeof import('onnxruntime-node');
async function loadOrt(): Promise<Ort> {
  try {
    return await import('onnxruntime-node');
  } catch {
    throw new Error('Para calcular la profundidad en Node hace falta onnxruntime-node (npm install onnxruntime-node).');
  }
}

/** Proveedor de ONNX Runtime para la GPU en este sistema: WebGPU, DirectML (Windows) o CUDA (Linux). */
export function gpuProvider(ort: Ort): string | undefined {
  const list = (ort as { listSupportedBackends?: () => { name: string; bundled: boolean }[] }).listSupportedBackends?.() ?? [];
  return ['webgpu', 'dml', 'cuda'].find((n) => list.some((b) => b.name === n));
}

/**
 * Lo que tiene el equipo, en Node: la GPU a través de ONNX Runtime (no dice si admite media precisión:
 * se prueba fp16 y, si falla, fp32), los núcleos y la memoria.
 */
export async function detectNodeDepthDevice(): Promise<DepthDevice & { provider?: string }> {
  const ort = await loadOrt();
  const provider = gpuProvider(ort);
  const dev: DepthDevice & { provider?: string } = { cores: availableParallelism(), memory: Math.round(totalmem() / 2 ** 30) };
  if (provider) { dev.gpu = { name: `${{ webgpu: 'WebGPU', dml: 'DirectML', cuda: 'CUDA' }[provider]} (ONNX Runtime)`, f16: true }; dev.provider = provider; }
  else dev.gpuWhy = 'ONNX Runtime no trae ningún proveedor de GPU para este sistema';
  return dev;
}

const BACKEND_NAME: Record<DepthBackend, string> = { 'gpu-f16': 'la GPU (fp16)', 'gpu-f32': 'la GPU (fp32)', cpu: 'la CPU (int8)' };

/**
 * Motor de profundidad. Por defecto (`auto`) usa la GPU si ONNX Runtime la ofrece en este sistema (fp16
 * y, si falla, fp32) y si no, o si falla, la CPU con el modelo int8 (27 MB), que da mapas prácticamente
 * iguales. Descarga cada modelo la primera vez.
 */
export async function depthEngine(opts: { device?: DepthMode; onDownload?: (message: string) => void; onFallback?: (message: string) => void } = {}): Promise<DepthEngine> {
  const ort = await loadOrt();
  ort.env.logLevel = 'error';
  const dev = await detectNodeDepthDevice();
  const all = depthBackends(dev);
  const first = chooseDepthBackend(dev, opts.device ?? 'auto');
  if (opts.device && opts.device !== 'auto' && opts.device !== first) opts.onFallback?.(`No se puede usar ${BACKEND_NAME[opts.device]} (${dev.gpuWhy ?? 'no disponible'}); se usa ${BACKEND_NAME[first]}.`);
  const order = all.slice(all.indexOf(first));
  let backend = first, model = depthModel(depthPrecisionFor(backend));
  let session: import('onnxruntime-node').InferenceSession | undefined;

  const open = async (b: DepthBackend) => {
    const m = depthModel(depthPrecisionFor(b));
    const path = await ensureDepthModel(m, opts.onDownload);
    const s = await ort.InferenceSession.create(await readFile(path), {
      executionProviders: [b === 'cpu' ? 'cpu' : dev.provider!],
      // El modelo fp16 no admite todas las optimizaciones del grafo.
      graphOptimizationLevel: m.precision === 'fp16' ? 'basic' : 'all',
      logSeverityLevel: 3,
    });
    await session?.release();
    session = s; backend = b; model = m;
  };
  /** Pasa a la siguiente vía tras un fallo; si no quedan, lanza el error. */
  const fallback = async (e: unknown) => {
    const next = order[order.indexOf(backend) + 1];
    if (!next) throw e;
    opts.onFallback?.(`${BACKEND_NAME[backend]} ha fallado (${(e as Error).message}); se pasa a ${BACKEND_NAME[next]}.`);
    backend = next;
    try { await open(next); } catch (e2) { await fallback(e2); }
  };
  try { await open(first); } catch (e) { await fallback(e); }

  return {
    get backend() { return backend; },
    get model() { return model; },
    async estimate(input, o = {}) {
      for (;;) {
        try {
          const s = session!;
          const map = await estimateDepth(input, async (t) => {
            const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', t.data, [1, 3, t.height, t.width]) });
            const data = out[s.outputNames[0]].data as Float32Array;
            checkDepthOutput(data);
            return data;
          }, o);
          return { png: encodeDepthPng(map), width: map.width, height: map.height };
        } catch (e) {
          if (o.signal?.aborted) throw e;
          await fallback(e);
        }
      }
    },
    close: async () => { await session?.release(); },
  };
}
