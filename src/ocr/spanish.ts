// Limpieza del texto leído en español (reglas del rotulado de cómic, sin diccionario):
// - letras A-Z, Ñ y Ç; acentos solo en las cinco vocales (siempre agudo) y uno por palabra;
// - la diéresis se quita (Ü → U) y las consonantes con tilde o diéresis quedan sin ella (salvo Ñ y Ç);
// - signos: . , ; : ! ? ¡ ¿, comillas, cifras y el guion dentro de la línea («¡S-SÍ!»);
// - paréntesis y corchetes fuera; «…» pasa a «...»; lo demás se quita;
// - una palabra partida con guion entre líneas se une.

export const isSpanish = (lang?: string) => !!lang && lang.toLowerCase().split('-')[0] === 'es';

const ACUTE: Record<string, string> = { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú' };
const PLAIN: Record<string, string> = { á: 'a', é: 'e', í: 'i', ó: 'o', ú: 'u', Á: 'A', É: 'E', Í: 'I', Ó: 'O', Ú: 'U' };
/** Letras sin descomposición que el modelo puede devolver. */
const LOOKALIKE: Record<string, string> = { ı: 'i', ł: 'l', Ł: 'L', ø: 'o', Ø: 'O', đ: 'd', Đ: 'D', ħ: 'h', ŧ: 't', ƒ: 'f', ſ: 's', ß: 'ss', æ: 'ae', Æ: 'AE', œ: 'oe', Œ: 'OE' };
const ALLOWED = /[A-Za-zÑñÇçÁÉÍÓÚáéíóú0-9 .,;:!?¡¿«»"\-—]/u;
const DIAERESIS = '̈', TILDE = '̃', CEDILLA = '̧';

/** Una letra (con sus marcas combinadas) según las reglas: vocal con acento agudo o sin nada; Ñ, Ç. */
function letter(base: string, marks: string): string {
  if (!marks) return base;
  if (/[aeiouAEIOU]/.test(base)) return marks.includes(DIAERESIS) ? base : ACUTE[base];
  if (/[nN]/.test(base) && marks.includes(TILDE)) return base === 'n' ? 'ñ' : 'Ñ';
  if (/[cC]/.test(base) && marks.includes(CEDILLA)) return base === 'c' ? 'ç' : 'Ç';
  return base;
}

/** Deja un solo acento por palabra: el último (las vocales acentuadas de más son errores de lectura). */
export function oneAccent(word: string): string {
  const at = [...word].map((c, i) => (PLAIN[c] ? i : -1)).filter((i) => i >= 0);
  if (at.length <= 1) return word;
  const keep = at.at(-1)!;
  return [...word].map((c, i) => (PLAIN[c] && i !== keep ? PLAIN[c] : c)).join('');
}

export const stripAccents = (w: string) => [...w].map((c) => PLAIN[c] ?? c).join('');

/** Aplica las reglas. `changed` si se ha cambiado algo más que los espacios. */
export function cleanSpanish(text: string): { text: string; changed: boolean } {
  let out = '';
  for (const g of text.normalize('NFD').match(/\P{M}\p{M}*/gu) ?? []) {
    const base = g[0], marks = g.slice(1);
    out += LOOKALIKE[base] ?? letter(base, marks);
  }
  out = out
    .replace(/…/g, '...')
    .replace(/[“”„‟″〃]/g, '"')
    .replace(/[‹›]/g, (c) => (c === '‹' ? '«' : '»'))
    .replace(/[–―]/g, '—')
    // Palabra partida con guion entre líneas que no se unió al juntar las líneas.
    .replace(/(\p{L})[-‐]\s+(\p{Ll}|\p{Lu}(?=\p{L}))/gu, '$1$2')
    .replace(/[()[\]{}]/g, ' ');
  out = [...out].filter((c) => ALLOWED.test(c)).join('');
  out = out.replace(/\p{L}+/gu, oneAccent)
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.;:!?»])/g, '$1').replace(/([¡¿«])\s+/g, '$1')
    .trim();
  return { text: out, changed: out !== text.replace(/\s+/g, ' ').trim() };
}
