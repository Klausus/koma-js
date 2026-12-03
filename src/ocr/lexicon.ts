// Revisión con diccionario del texto leído por el OCR (de momento, español): el léxico se construye
// con un diccionario Hunspell del país (nspell) y la lista de palabras más usadas, y cada texto se
// revisa con correctSpanish. Universal: los ficheros los aporta quien llama (en Node, loadLexicon de
// koma-js/node los descarga; en el navegador, koma-studio los instala).
import { correctSpanish, repeatedWords, type Lexicon } from './correct.ts';

/** Léxico a partir del diccionario Hunspell (.aff y .dic) y la lista de frecuencias («palabra cuenta» por línea). */
export async function buildLexicon(files: { aff: string; dic: string; freq: string }): Promise<Lexicon> {
  const { default: nspell } = await import('nspell');
  const spell = nspell(files.aff, files.dic);
  const freq = new Map<string, number>();
  files.freq.split('\n').forEach((line, i) => { const w = line.split(' ')[0]; if (w) freq.set(w, i); });
  // Vale si está en cualquiera de los dos: el de LibreOffice no tiene muchos coloquialismos («ponme»,
  // «flipar»…) y la lista de subtítulos sí.
  return { has: (w: string) => freq.has(w) || spell.correct(w), rank: (w: string) => freq.get(w) ?? Infinity };
}

export interface TextReview {
  /** El texto corregido (igual que el original si no hay nada claro que corregir). */
  text: string;
  fixes: { from: string; to: string }[];
  /** Palabras que no están en el diccionario y no se han podido corregir: hay que mirarlas. */
  unknown: string[];
}

/**
 * Revisa unos textos (por id) con el léxico. Valen también las palabras que se repiten en ellos
 * (nombres propios) y las de `known` (p. ej. las de la transcripción ya revisada).
 */
export function reviewTexts(texts: Record<string, string>, lex: Lexicon, known: Iterable<string> = []): Record<string, TextReview> {
  const ok = repeatedWords(Object.values(texts));
  for (const w of known) ok.add(w.toLocaleLowerCase('es'));
  const out: Record<string, TextReview> = {};
  for (const [id, t] of Object.entries(texts)) {
    const r = correctSpanish(t, lex, ok);
    out[id] = { text: r.text, fixes: r.fixes, unknown: r.unknown };
  }
  return out;
}

/** Palabras (de dos letras o más) de unos textos, en minúsculas. */
export const wordsOf = (texts: Iterable<string>) => [...texts].flatMap((t) => [...t.matchAll(/\p{L}{2,}/gu)].map((m) => m[0].toLocaleLowerCase('es')));
