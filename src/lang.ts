// Etiquetas de idioma: forma canónica y alias normativos (spec §4.4.1 y §4.4.2).
import aliases from './data/lang-aliases-0.1.json' with { type: 'json' };

const lowerKeys = <T>(o: Record<string, T>) => new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
const TAGS = lowerKeys(aliases.tags);
const PRIMARY = lowerKeys(aliases.primary);
const SUSPICIOUS = lowerKeys(aliases.suspicious);

/** Mayúsculas canónicas de BCP 47, sin aplicar alias (`pt-br` → `pt-BR`). */
export function canonicalCase(tag: string): string {
  return tag
    .split('-')
    .map((s, i) => {
      if (i === 0) return s.toLowerCase();
      if (/^\d{3}$/.test(s) || s.length === 2) return s.toUpperCase();
      if (s.length === 4) return s[0].toUpperCase() + s.slice(1).toLowerCase();
      return s.toLowerCase();
    })
    .join('-');
}

/** Forma canónica con los alias aplicados (`es-LA` → `es-419`, `jp-JP` → `ja-JP`). */
export function canonicalLang(tag: string): string {
  const parts = canonicalCase(tag).split('-');
  const primary = PRIMARY.get(parts[0]);
  if (primary) parts[0] = primary.canonical;
  const joined = parts.join('-');
  return TAGS.get(joined.toLowerCase())?.canonical ?? joined;
}

/** Explicación si la etiqueta es un código válido pero sospechoso (`br`, `kr`, `se` sueltos). */
export function suspiciousLang(tag: string): string | undefined {
  return SUSPICIOUS.get(tag.toLowerCase());
}
