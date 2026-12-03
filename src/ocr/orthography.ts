// Ortografía del español (y gallego, asturiano): toda exclamación abre con «¡» y toda pregunta con
// «¿». El modelo, entrenado con más textos de otras lenguas, a veces no ve el signo de apertura o lo
// lee como «i», «l» o «|». Respaldo de la detección por forma (lines.ts).

const INVERTED = ['es', 'gl', 'ast'];
export const usesInvertedMarks = (lang?: string) => !!lang && INVERTED.includes(lang.toLowerCase().split('-')[0]);

/**
 * Añade el signo de apertura que falta a cada frase que acaba en «!» o «?». Una «i», «l», «|» o «1»
 * al principio de la frase (en un texto en mayúsculas) es el signo mal leído y se cambia; también una
 * «I» o «L» mayúsculas sueltas, separadas de la palabra. Si van pegadas («ILO SIENTO!»), solo el
 * diccionario puede decidir (dictionary.ts).
 */
export function fixInvertedMarks(text: string): { text: string; changed: boolean } {
  const chunks = text.match(/[^.!?…]*[.!?…]+|[^.!?…]+$/g) ?? [text];
  let open = { '!': false, '?': false }, changed = false;
  const out = chunks.map((chunk) => {
    const opener = { '!': '¡', '?': '¿' } as const;
    if (chunk.includes('¡')) open['!'] = true;
    if (chunk.includes('¿')) open['?'] = true;
    const end = /([!?])[!?]*\s*$/.exec(chunk)?.[1] as '!' | '?' | undefined;
    if (!end) return chunk;
    const other = end === '!' ? '?' : '!';
    const wasOpen = open[end] || (open[other] && /[!?]{2,}\s*$/.test(chunk));
    open = { '!': false, '?': false };
    if (wasOpen) return chunk;
    changed = true;
    const m = /^(\s*[«"'—–-]?\s*)((?:[il|1]\s?|[IL]\s)(?=\p{Lu}))?/u.exec(chunk)!;
    return `${m[1]}${opener[end]}${chunk.slice(m[0].length)}`;
  });
  return { text: out.join(''), changed };
}
