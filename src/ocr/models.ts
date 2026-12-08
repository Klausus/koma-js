// Modelos de reconocimiento de texto (OCR) PP-OCRv5 de PaddlePaddle (Apache-2.0), en ONNX: uno por
// alfabeto. Fijados por commit de Hugging Face y comprobados por su huella SHA-256. Los usa el OCR en
// Node (koma-js/node: ocrEngine) y los mismos instala koma-studio en el navegador.

export interface OcrModel {
  id: string;
  label: string;
  /** Idiomas (subetiqueta principal de BCP 47) que reconoce. */
  langs: string[];
  repo: string;
  revision: string;
  /** SHA-256 de inference.onnx. */
  sha256: string;
  size: number;
}

export const OCR_MODELS: OcrModel[] = [
  {
    id: 'latin', label: 'Alfabeto latino',
    langs: ['es', 'en', 'fr', 'it', 'pt', 'ca', 'gl', 'eu', 'de', 'nl', 'pl', 'ro', 'cs', 'sk', 'sl', 'hr', 'bs', 'hu', 'sv', 'da', 'no', 'nb', 'nn', 'fi', 'et', 'lv', 'lt', 'tr', 'id', 'ms', 'tl', 'la', 'af', 'sq', 'is', 'ga', 'cy', 'mt', 'oc', 'sw'],
    repo: 'PaddlePaddle/latin_PP-OCRv5_mobile_rec_onnx', revision: '89d3a50e2c27e2e7cceeab0e944c25c807d5db4f',
    sha256: '7888113072263cb471b93f66dd5e2ad70548dc526fa1ace760d0d973dd121498', size: 8_042_023,
  },
  {
    id: 'cjk', label: 'Chino y japonés (horizontal)', langs: ['zh', 'ja'],
    repo: 'PaddlePaddle/PP-OCRv5_mobile_rec_onnx', revision: 'ed152b8b495f84de93cda5709d768548a9127622',
    sha256: 'da72dc72ca4dc220df0dfde68c1dedc31c58d3e76a25871122e5056227d50092', size: 16_534_782,
  },
  {
    id: 'korean', label: 'Coreano', langs: ['ko'],
    repo: 'PaddlePaddle/korean_PP-OCRv5_mobile_rec_onnx', revision: '5c6f574b8e2230adf4287b33e736d71b9fabd28e',
    sha256: '92f0b7785e64fc9090106a241cf4c1eb97472824558272751b88a2a4476d3a08', size: 13_418_787,
  },
  {
    id: 'cyrillic', label: 'Alfabeto cirílico', langs: ['ru', 'uk', 'be', 'bg', 'sr', 'mk', 'kk', 'ky', 'mn', 'tg'],
    repo: 'PaddlePaddle/cyrillic_PP-OCRv5_mobile_rec_onnx', revision: '2cef88145434beb8afa9dd82d77d799eb1ad7b29',
    sha256: '5371ee1ddaa7983cc62d0818d99e982b6804638c85e4f960d59a574094e172e5', size: 8_048_799,
  },
];

/**
 * Detección de texto (PP-OCRv5 mobile det, Apache-2.0): dónde hay líneas de texto en la página, con
 * cualquier fondo y color. Sirve para todos los idiomas. Lo usan la detección de bocadillos en Node
 * (textDetEngine) y en koma-studio.
 */
export const TEXT_DET_MODEL = {
  id: 'det', label: 'Detección de texto',
  repo: 'PaddlePaddle/PP-OCRv5_mobile_det_onnx', revision: 'e6f4fa85f00e168c862bc462aebca69eef9b3d3d',
  sha256: 'a431985659dc921974177a95adcfbb90fd9e51989a5e04d70d0b75f597b6e61d', size: 4_826_518,
} as const;

/** Modelo para un idioma (etiqueta BCP 47). */
export function ocrModelFor(lang: string | undefined): OcrModel | undefined {
  const primary = lang?.toLowerCase().split('-')[0];
  return primary ? OCR_MODELS.find((m) => m.langs.includes(primary)) : undefined;
}

/** Lista de caracteres del modelo (`character_dict:` de inference.yml), sin depender de un lector de YAML. */
export function parseCharDict(yml: string): string[] {
  const lines = yml.split('\n');
  const start = lines.findIndex((l) => /^\s*character_dict:\s*$/.test(l));
  if (start < 0) throw new Error('inference.yml sin character_dict');
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const m = /^\s*- (.*)$/.exec(l);
    if (!m) { if (l.trim() === '') continue; break; }
    let v = m[1];
    if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) v = v.slice(1, -1).replace(/''/g, "'");
    else if (v.startsWith('"') && v.endsWith('"')) v = JSON.parse(v);
    out.push(v);
  }
  return out;
}
