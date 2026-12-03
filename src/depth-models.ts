// Modelos de profundidad (extensión depth, spec §10.1): Depth Anything V2 Small (Apache-2.0), en las
// versiones ONNX de onnx-community, fijadas por commit de Hugging Face y comprobadas por su huella
// SHA-256. Los usa el cálculo en Node (koma-js/node: depthEngine) y los mismos instala koma-studio en
// el navegador. int8 para la CPU; fp16 para las GPU con media precisión (mismo resultado que fp32) y
// fp32 para las que no.

export type DepthPrecision = 'int8' | 'fp16' | 'fp32';

export interface DepthModel {
  precision: DepthPrecision;
  label: string;
  repo: string;
  revision: string;
  /** Ruta del modelo dentro del repositorio. */
  file: string;
  /** SHA-256 del fichero. */
  sha256: string;
  size: number;
}

const REPO = 'onnx-community/depth-anything-v2-small';
const REV = '4472b7362082ad9968fee890ca0f1e5aca36b93d';

export const DEPTH_MODELS: DepthModel[] = [
  { precision: 'int8', label: 'Depth Anything V2 Small (int8)', repo: REPO, revision: REV, file: 'onnx/model_quantized.onnx',
    sha256: 'fcf51f1b230362b28690bb9d1809bf0431f29cad20534e3f589bd7285547f20d', size: 27_258_801 },
  { precision: 'fp16', label: 'Depth Anything V2 Small (fp16)', repo: REPO, revision: REV, file: 'onnx/model_fp16.onnx',
    sha256: '2df6223f206b5164e21f664ace61dabeb9bb6a49b8b5a3e00510b4807d0f5b04', size: 49_642_442 },
  { precision: 'fp32', label: 'Depth Anything V2 Small (fp32)', repo: REPO, revision: REV, file: 'onnx/model.onnx',
    sha256: 'afb6a5c28f3b6bf1618c6e43f02073ef9dfdc70e937502d51603e57b0a1df10c', size: 99_060_839 },
];

/** El modelo de una precisión. */
export function depthModel(precision: DepthPrecision = 'int8'): DepthModel {
  return DEPTH_MODELS.find((m) => m.precision === precision)!;
}
