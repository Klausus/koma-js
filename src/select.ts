// Selección de traducción (spec §6.3) con la tabla normativa lang-fallback.
import fallback from './data/lang-fallback-0.1.json' with { type: 'json' };
import { canonicalLang } from './lang.ts';

const PARENTS = new Map<string, string | null>(
  Object.entries(fallback.parents as Record<string, string | null>).map(([k, v]) => [k.toLowerCase(), v]),
);
const SCRIPTS = new Map(Object.entries(fallback.scripts).map(([k, v]) => [k.toLowerCase(), v]));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Forma de comparación: canónica y con la escritura implícita explícita (`zh-TW` → `zh-Hant-TW`). */
export function comparisonForm(tag: string): string {
  const c = canonicalLang(tag);
  return SCRIPTS.get(c.toLowerCase()) ?? c;
}

/** Cadena de respaldo (`es-MX` → `es-419` → `es`). */
export function fallbackChain(tag: string): string[] {
  const out: string[] = [];
  let t = tag;
  for (;;) {
    out.push(t);
    const key = t.toLowerCase();
    if (PARENTS.has(key)) {
      const p = PARENTS.get(key);
      if (p == null) break;
      t = p;
      continue;
    }
    const parts = t.split('-');
    if (parts.length <= 1) break;
    parts.pop();
    t = parts.join('-');
  }
  return out;
}

function langScript(tag: string) {
  const p = tag.split('-');
  return { lang: p[0].toLowerCase(), script: p[1] && /^[a-z]{4}$/i.test(p[1]) ? p[1].toLowerCase() : '' };
}

export interface Candidate {
  id: string;
  lang: string;
  lettering?: 'image' | 'text';
}

/**
 * Elige la traducción según los idiomas preferidos del usuario (spec §6.3).
 * Devuelve el id elegido, o null si no hay nada que elegir (se muestran las imágenes tal cual).
 */
export function selectTranslation(translations: Candidate[], prefs: string[], remembered?: string): string | null {
  if (remembered !== undefined && translations.some((t) => t.id === remembered)) return remembered;
  const forms = translations.map((t) => {
    const f = comparisonForm(t.lang);
    return { t, f, ls: langScript(f) };
  });
  // Primera pasada: cadena de respaldo y, después, mismo idioma y escritura con otra región.
  for (const raw of prefs) {
    const P = comparisonForm(raw);
    for (const tag of fallbackChain(P)) {
      const hit = forms.find((x) => same(x.f, tag));
      if (hit) return hit.t.id;
    }
    const ps = langScript(P);
    const hit = forms.find((x) => x.ls.lang === ps.lang && x.ls.script === ps.script);
    if (hit) return hit.t.id;
  }
  // Segunda pasada: mismo idioma con otra escritura.
  for (const raw of prefs) {
    const ps = langScript(comparisonForm(raw));
    const hit = forms.find((x) => x.ls.lang === ps.lang);
    if (hit) return hit.t.id;
  }
  return translations.find((t) => t.lettering === 'image')?.id ?? null;
}
