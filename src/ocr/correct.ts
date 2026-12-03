// Revisión con diccionario del texto leído por el OCR en español (opcional). Para cada palabra que
// no está en el diccionario se prueban correcciones típicas de lectura:
// - el acento (quitarlo, o ponerlo en otra vocal: uno por palabra);
// - una letra de más al principio de la primera palabra o al final de la última (de las que salen
//   de un signo mal leído: I, L, 1, J, T, Z…);
// - una letra confundida (I/L/1, O/0/Q/D, N/Ñ/H, U/V…), o una de más en medio;
// - «¡» o «¿» leídos como I, L o 1 pegados a la primera palabra de una frase que acaba en «!» o «?».
// Si hay una corrección clara se aplica, y el texto se marca para revisar. Si no, solo se marca.
// Las palabras que ya están en la transcripción o se repiten en lo leído (nombres propios) valen.
import { stripAccents } from './spanish.ts';

export interface Lexicon {
  /** ¿Existe la palabra (en minúsculas)? */
  has(word: string): boolean;
  /** Puesto por frecuencia (0 la más usada); Infinity si no se sabe. */
  rank(word: string): number;
}

const ACUTE: Record<string, string> = { a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú' };
/** Letras que el modelo confunde entre sí (en minúsculas). */
const CONFUSED: Record<string, string[]> = {
  i: ['l', 't', '1'], l: ['i', 't', '1'], '1': ['i', 'l'], t: ['l', 'i'],
  o: ['c', 'd', 'q', 'a', 'e', 'u', '0'], '0': ['o'], q: ['o'], d: ['o', 'b'], c: ['e', 'o', 'g'],
  e: ['c', 'f'], f: ['e'], u: ['v', 'o'], v: ['u', 'y'], y: ['v'],
  n: ['ñ', 'h', 'm', 'r'], ñ: ['n'], h: ['n'], m: ['n'], r: ['n', 'k'], k: ['r'],
  b: ['h', 'd', '8'], '8': ['b'], s: ['5'], '5': ['s'], g: ['c'], z: ['2'], '2': ['z'],
};

const STRAY = /^[il1|jtz2fr]$/;

/** Variantes de acento de una palabra: sin acento y con uno en cada vocal. */
function accentVariants(w: string): string[] {
  const base = stripAccents(w);
  const out = [base];
  [...base].forEach((c, i) => { if (ACUTE[c]) out.push(base.slice(0, i) + ACUTE[c] + base.slice(i + 1)); });
  return out;
}

/** Correcciones posibles, cada una con su coste (cuanto menos, más probable). */
function candidates(w: string, first: boolean, last: boolean): Map<string, number> {
  const out = new Map<string, number>();
  const add = (c: string, cost: number) => { if (c.length >= 1 && c !== w && (out.get(c) ?? Infinity) > cost) out.set(c, cost); };
  for (const v of accentVariants(w)) add(v, 0.5);
  const chars = [...w];
  // Letra de más al principio o al final: solo las que salen de leer mal un signo o una mancha
  // (¡ ¿ ! leídos como I, L, 1, J, T, Z…); una vocal o una S finales son parte de la palabra.
  if (chars.length > 2) {
    if (first && STRAY.test(chars[0])) for (const v of accentVariants(chars.slice(1).join(''))) add(v, 1);
    if (last && STRAY.test(chars.at(-1)!)) for (const v of accentVariants(chars.slice(0, -1).join(''))) add(v, 1);
  }
  chars.forEach((c, i) => {
    for (const alt of CONFUSED[stripAccents(c)] ?? []) {
      const s = [...chars]; s[i] = alt;
      for (const v of accentVariants(s.join(''))) add(v, 1.2);
    }
    // Una letra de más en medio (las de los extremos solo si son de las sobrantes típicas, arriba).
    if (chars.length >= 5 && i > 0 && i < chars.length - 1) add([...chars.slice(0, i), ...chars.slice(i + 1)].join(''), 1.6);
  });
  // «rn» leído en vez de «m» y al revés.
  for (let i = w.indexOf('rn'); i >= 0; i = w.indexOf('rn', i + 1)) add(w.slice(0, i) + 'm' + w.slice(i + 2), 1.2);
  return out;
}

/**
 * La mejor corrección, si es clara: la de menor coste y, a igual coste, mucho más frecuente. Salvo
 * los acentos, solo se corrige hacia palabras de uso común (con frecuencia conocida): cambiar una
 * letra para llegar a una palabra rara suele estropear más que arreglar.
 */
function best(w: string, lex: Lexicon, first: boolean, last: boolean): string | undefined {
  const valid = [...candidates(w, first, last)].filter(([c, cost]) => lex.has(c) && (cost <= 0.5 || lex.rank(c) < Infinity));
  if (!valid.length) return undefined;
  const min = Math.min(...valid.map(([, cost]) => cost));
  const top = valid.filter(([, cost]) => cost === min).sort((a, b) => lex.rank(a[0]) - lex.rank(b[0]));
  if (top.length === 1) return top[0][0];
  const [a, b] = [lex.rank(top[0][0]), lex.rank(top[1][0])];
  return a < Infinity && (b === Infinity || a * 4 <= b) ? top[0][0] : undefined;
}

/** Copia las mayúsculas del original (todo mayúsculas, o solo la inicial). */
function sameCase(orig: string, fixed: string): string {
  if (orig === orig.toLocaleUpperCase('es')) return fixed.toLocaleUpperCase('es');
  if (orig[0] === orig[0].toLocaleUpperCase('es')) return fixed[0].toLocaleUpperCase('es') + fixed.slice(1);
  return fixed;
}

export interface Correction { text: string; fixes: { from: string; to: string }[]; unknown: string[] }

/** Revisa un texto. `known`: palabras que valen aunque no estén en el diccionario (en minúsculas). */
export function correctSpanish(text: string, lex: Lexicon, known: Set<string> = new Set()): Correction {
  const fixes: Correction['fixes'] = [], unknown: string[] = [];
  const ok = (w: string) => lex.has(w) || known.has(w);
  // 1. Signo de apertura leído como letra pegada a la primera palabra de una frase con «!» o «?».
  text = text.replace(/(^|[.!?…]\s*)([^.!?…]*?)([!?])(?=[!?]*(\s|$))/g, (all, pre: string, body: string, end: string) => {
    if (body.includes(end === '!' ? '¡' : '¿')) return all;
    const m = /^(\s*[«"—-]?\s*)([IiLl1|])(\p{L}+)/u.exec(body);
    if (!m) return all;
    const word = (m[2] + m[3]).toLocaleLowerCase('es'), rest = m[3].toLocaleLowerCase('es');
    if (ok(word) || !ok(rest)) return all;
    fixes.push({ from: m[2] + m[3], to: (end === '!' ? '¡' : '¿') + m[3] });
    return pre + m[1] + (end === '!' ? '¡' : '¿') + body.slice(m[0].length - m[3].length) + end;
  });
  // 2. Palabra a palabra (las partes de «S-SÍ» por separado; las de una letra y las cifras, no).
  const words = [...text.matchAll(/\p{L}+/gu)];
  let out = '', at = 0;
  words.forEach((m, k) => {
    const orig = m[0], w = orig.toLocaleLowerCase('es');
    out += text.slice(at, m.index);
    at = m.index! + orig.length;
    if ([...w].length < 2 || ok(w)) { out += orig; return; }
    const fix = best(w, lex, k === 0, k === words.length - 1);
    if (fix) { const to = sameCase(orig, fix); fixes.push({ from: orig, to }); out += to; }
    else { unknown.push(orig); out += orig; }
  });
  out += text.slice(at);
  return { text: out, fixes, unknown };
}

/** Palabras (en minúsculas) de unos textos que aparecen al menos `times` veces. */
export function repeatedWords(texts: string[], times = 2): Set<string> {
  const n = new Map<string, number>();
  for (const t of texts) for (const m of t.matchAll(/\p{L}{2,}/gu)) { const w = m[0].toLocaleLowerCase('es'); n.set(w, (n.get(w) ?? 0) + 1); }
  return new Set([...n].filter(([, c]) => c >= times).map(([w]) => w));
}
