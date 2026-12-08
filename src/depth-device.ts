// Dónde se calcula la profundidad (extensión depth, spec §10.1): qué admite el equipo y qué vía se
// elige. Universal; la detección en el navegador (WebGPU) está aquí y la de Node en depth-node.ts.
//
// Por defecto: GPU con fp16 si la GPU admite media precisión, GPU con fp32 si no, y CPU (int8) si no
// hay GPU útil (sin WebGPU o con el adaptador emulado por software). Una GPU que falla o va más lenta
// que la CPU se recuerda (badGpus) para no volver a elegirla sola.
//
// NPU: ONNX Runtime con Core ML (el Neural Engine del Mac) es más lento que la CPU con este modelo
// (medido: 1–6 s por página frente a 0,9). El Neural Engine de verdad pide el modelo Core ML de Apple,
// desde código nativo (la aplicación de escritorio); en el navegador, WebNN, cuando sea estable.
import type { DepthPrecision } from './depth-models.ts';

export type DepthBackend = 'gpu-f16' | 'gpu-f32' | 'cpu';
export type DepthMode = 'auto' | DepthBackend;

export interface DepthDevice {
  /** GPU útil (no la emulada por software), si la hay, y si admite media precisión. */
  gpu?: { name: string; f16: boolean };
  /** Por qué no se puede usar la GPU, si no se puede. */
  gpuWhy?: string;
  /** Núcleos de la CPU. */
  cores: number;
  /** Memoria del equipo en GB, si se sabe (Chrome la da redondeada, como mucho 8). */
  memory?: number;
}

/** Modelo que usa cada vía. */
export const depthPrecisionFor = (b: DepthBackend): DepthPrecision => (b === 'gpu-f16' ? 'fp16' : b === 'gpu-f32' ? 'fp32' : 'int8');

/** Vías que admite el equipo, de mejor a peor (sin las GPU que se sabe que no sirven). */
export function depthBackends(dev: DepthDevice, badGpus: Record<string, string> = {}): DepthBackend[] {
  const out: DepthBackend[] = [];
  if (dev.gpu && !badGpus[dev.gpu.name]) {
    if (dev.gpu.f16) out.push('gpu-f16');
    out.push('gpu-f32');
  }
  out.push('cpu');
  return out;
}

/** La vía que se usa: la elegida si el equipo la admite, o la mejor disponible. */
export function chooseDepthBackend(dev: DepthDevice, mode: DepthMode = 'auto', badGpus: Record<string, string> = {}): DepthBackend {
  const list = depthBackends(dev, badGpus);
  return mode !== 'auto' && list.includes(mode) ? mode : list[0];
}

/**
 * Páginas a la vez en la CPU del navegador: un worker de un hilo por página (no hace falta el
 * aislamiento COOP/COEP de los hilos). Por defecto, los núcleos menos dos, entre 1 y 4, y como mucho
 * 2 si el equipo tiene poca memoria (cada worker ocupa unos 250 MB). En Node no hace falta: ONNX
 * Runtime ya usa varios hilos.
 */
export function depthWorkers(dev: DepthDevice, override?: number): number {
  if (override) return Math.max(1, Math.min(dev.cores, override));
  const byCores = Math.max(1, Math.min(4, dev.cores - 2));
  return dev.memory !== undefined && dev.memory <= 4 ? Math.min(2, byCores) : byCores;
}

interface GpuAdapter {
  features: Set<string>;
  isFallbackAdapter?: boolean;
  info?: { vendor?: string; architecture?: string; device?: string; description?: string; isFallbackAdapter?: boolean };
}
interface GpuEntry { requestAdapter(o?: object): Promise<GpuAdapter | null> }

/** Lo que tiene el equipo, en el navegador (o donde haya `navigator.gpu`). */
export async function detectWebDepthDevice(nav: { gpu?: unknown; hardwareConcurrency?: number; deviceMemory?: number } = globalThis.navigator ?? {}): Promise<DepthDevice> {
  const dev: DepthDevice = { cores: nav.hardwareConcurrency || 2, ...(nav.deviceMemory ? { memory: nav.deviceMemory } : {}) };
  const gpu = nav.gpu as GpuEntry | undefined;
  if (!gpu) { dev.gpuWhy = 'Este navegador no tiene WebGPU'; return dev; }
  try {
    const a = await gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!a) dev.gpuWhy = 'No hay ninguna GPU disponible para WebGPU';
    else if (a.info?.isFallbackAdapter || a.isFallbackAdapter) dev.gpuWhy = 'Solo hay una GPU emulada por software (más lenta que la CPU)';
    else {
      const i = a.info ?? {};
      // Sin repetir: Safari da «apple» como fabricante y como arquitectura; Firefox no da ninguno.
      const name = [...new Set([i.vendor, i.architecture, i.device, i.description].filter(Boolean))].join(' ').trim() || 'GPU';
      dev.gpu = { name, f16: a.features.has('shader-f16') };
    }
  } catch (e) { dev.gpuWhy = `WebGPU no funciona: ${(e as Error).message}`; }
  return dev;
}
