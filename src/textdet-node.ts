// Detección de texto en Node: el modelo PP-OCRv5 det (TEXT_DET_MODEL) con ONNX Runtime para Node, en
// la GPU (WebGPU, DirectML o CUDA, si ONNX Runtime la trae para este sistema) o en la CPU. En
// «automático» se mide una vez cuál va más deprisa en este equipo y se recuerda (en la caché de koma):
// la GPU no siempre gana con un modelo tan pequeño, y cargarla cuesta.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { arch, cpus, platform } from 'node:os';
import { join } from 'node:path';
import { gpuProvider } from './depth-node.ts';
import { komaCacheDir } from './ocr-node.ts';
import { TEXT_DET_MODEL } from './ocr/models.ts';
import { benchmarkTextDet, type TextDetRunner } from './textdet.ts';

export type TextDetDevice = 'auto' | 'gpu' | 'cpu';

export interface TextDetEngine {
  /** Dónde se ejecuta y por qué. */
  backend: 'gpu' | 'cpu';
  why: string;
  run: TextDetRunner;
  close(): Promise<void>;
}

type Ort = typeof import('onnxruntime-node');
async function loadOrt(): Promise<Ort> {
  try {
    return await import('onnxruntime-node');
  } catch {
    throw new Error('Para detectar el texto con el modelo en Node hace falta onnxruntime-node (npm install onnxruntime-node).');
  }
}

/** Descarga (si hace falta) el modelo de detección y devuelve dónde está. */
export async function ensureTextDetModel(onDownload?: (message: string) => void): Promise<string> {
  const m = TEXT_DET_MODEL;
  const dir = join(komaCacheDir(), 'det', m.revision.slice(0, 12));
  const path = join(dir, 'inference.onnx');
  if (existsSync(path)) return path;
  await mkdir(dir, { recursive: true });
  onDownload?.(`Descargando el modelo de detección de texto (${(m.size / 1e6).toFixed(1)} MB), solo la primera vez…`);
  const res = await fetch(`https://huggingface.co/${m.repo}/resolve/${m.revision}/inference.onnx`);
  if (!res.ok) throw new Error(`No se ha podido descargar el modelo de detección de texto (${res.status}).`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (createHash('sha256').update(bytes).digest('hex') !== m.sha256) throw new Error('El modelo de detección de texto descargado no es el esperado (huella distinta).');
  await writeFile(`${path}.part`, bytes);
  await rename(`${path}.part`, path);
  return path;
}

/** Lo medido en este equipo: qué fue más rápido, para no volver a medirlo cada vez. */
const benchFile = () => join(komaCacheDir(), 'det', 'velocidad.json');
const machineKey = (provider: string) => `${platform()}-${arch()}-${cpus()[0]?.model ?? '?'}-${cpus().length}-${provider}-${TEXT_DET_MODEL.revision.slice(0, 12)}`;
async function readBench(): Promise<Record<string, { cpu: number; gpu?: number }>> {
  try { return JSON.parse(await readFile(benchFile(), 'utf8')); } catch { return {}; }
}

/**
 * Motor de detección de texto. `auto` (por defecto): si hay GPU, la primera vez mide la GPU y la CPU con
 * una página típica y se queda con la más rápida (y lo recuerda); si la GPU falla, la CPU.
 */
/** Lo medido en este equipo (ms por página en la CPU y en la GPU), si ya se midió. */
export async function textDetSpeed(): Promise<{ cpu: number; gpu?: number } | undefined> {
  const ort = await loadOrt();
  const provider = gpuProvider(ort);
  return provider ? (await readBench())[machineKey(provider)] : undefined;
}

export async function textDetEngine(opts: { device?: TextDetDevice; remeasure?: boolean; onDownload?: (message: string) => void; onFallback?: (message: string) => void } = {}): Promise<TextDetEngine> {
  const ort = await loadOrt();
  ort.env.logLevel = 'error';
  const model = await readFile(await ensureTextDetModel(opts.onDownload));
  const provider = gpuProvider(ort);
  const open = async (b: 'gpu' | 'cpu') => {
    const s = await ort.InferenceSession.create(model, { executionProviders: [b === 'gpu' ? provider! : 'cpu'], graphOptimizationLevel: 'all', logSeverityLevel: 3 });
    const run: TextDetRunner = async (data, w, h) => {
      const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, h, w]) });
      return out[s.outputNames[0]].data as Float32Array;
    };
    return { s, run };
  };
  const device = opts.device ?? 'auto';
  if (device === 'gpu' && !provider) opts.onFallback?.('ONNX Runtime no trae GPU para este sistema: se detecta en la CPU.');
  let choice: 'gpu' | 'cpu' = device === 'cpu' || !provider ? 'cpu' : 'gpu';
  let why = !provider ? 'sin GPU en ONNX Runtime para este sistema' : device === 'auto' ? '' : 'elegido';
  if (device === 'auto' && provider) {
    const key = machineKey(provider), bench = await readBench();
    let m = opts.remeasure ? undefined : bench[key];
    if (!m) {
      const cpu = await open('cpu');
      const cpuMs = await benchmarkTextDet(cpu.run);
      await cpu.s.release();
      let gpuMs: number | undefined;
      try { const g = await open('gpu'); gpuMs = await benchmarkTextDet(g.run); await g.s.release(); } catch { /* la GPU no sirve */ }
      m = { cpu: Math.round(cpuMs), ...(gpuMs !== undefined ? { gpu: Math.round(gpuMs) } : {}) };
      await mkdir(join(komaCacheDir(), 'det'), { recursive: true });
      await writeFile(benchFile(), JSON.stringify({ ...bench, [key]: m }, null, 1));
    }
    choice = m.gpu !== undefined && m.gpu < m.cpu ? 'gpu' : 'cpu';
    why = `lo más rápido en este equipo: GPU ${m.gpu ?? "—"} ms, CPU ${m.cpu} ms por página`;
  }
  let sess: Awaited<ReturnType<typeof open>>;
  try { sess = await open(choice); } catch (e) {
    if (choice === 'cpu') throw e;
    opts.onFallback?.(`La GPU ha fallado (${(e as Error).message}); se detecta en la CPU.`);
    choice = 'cpu'; why = 'la GPU ha fallado';
    sess = await open('cpu');
  }
  // Si la GPU falla a mitad (memoria, controlador), se sigue en la CPU.
  const engine: TextDetEngine = {
    backend: choice, why,
    run: async (data, w, h) => {
      try { return await sess.run(data, w, h); } catch (e) {
        if (engine.backend === 'cpu') throw e;
        opts.onFallback?.(`La GPU ha fallado (${(e as Error).message}); se sigue en la CPU.`);
        await sess.s.release().catch(() => {});
        sess = await open('cpu');
        engine.backend = 'cpu'; engine.why = 'la GPU ha fallado';
        return sess.run(data, w, h);
      }
    },
    close: () => sess.s.release(),
  };
  return engine;
}
