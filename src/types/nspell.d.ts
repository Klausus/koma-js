// nspell (MIT): corrector Hunspell en JavaScript. No trae tipos.
declare module 'nspell' {
  interface NSpell { correct(word: string): boolean; suggest(word: string): string[]; add(word: string): NSpell }
  export default function nspell(aff: string | Uint8Array, dic?: string | Uint8Array): NSpell;
}
