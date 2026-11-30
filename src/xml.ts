// Lector de XML mínimo, sin dependencias, para importar ACBF en el navegador y en Node.
// No valida ni expande entidades definidas en el documento (solo las cinco predefinidas y las
// numéricas): así no es vulnerable a la expansión de entidades ("billion laughs").

export interface XmlElement {
  /** Nombre local, sin prefijo de espacio de nombres. */
  name: string;
  attrs: Record<string, string>;
  children: (XmlElement | string)[];
}

export class XmlError extends Error {}

const decode = (s: string) =>
  s.indexOf('&') < 0 ? s : s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, e: string) =>
    e[0] === '#'
      ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10))
      : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()] ?? m);

const local = (name: string) => name.slice(name.indexOf(':') + 1);

/** Analiza un documento XML y devuelve su elemento raíz. */
export function parseXml(text: string): XmlElement {
  const root: XmlElement = { name: '#document', attrs: {}, children: [] };
  const stack: XmlElement[] = [root];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) { pushText(text.slice(i)); break; }
    if (lt > i) pushText(text.slice(i, lt));
    if (text.startsWith('<!--', lt)) {
      const end = text.indexOf('-->', lt + 4);
      if (end < 0) throw new XmlError('Comentario sin cerrar.');
      i = end + 3;
    } else if (text.startsWith('<![CDATA[', lt)) {
      const end = text.indexOf(']]>', lt + 9);
      if (end < 0) throw new XmlError('CDATA sin cerrar.');
      stack[stack.length - 1].children.push(text.slice(lt + 9, end));
      i = end + 3;
    } else if (text.startsWith('<?', lt)) {
      const end = text.indexOf('?>', lt + 2);
      if (end < 0) throw new XmlError('Instrucción de proceso sin cerrar.');
      i = end + 2;
    } else if (text.startsWith('<!', lt)) {
      // DOCTYPE: se salta (incluido el subconjunto interno entre corchetes) sin interpretarlo.
      let j = lt + 2, depth = 0;
      for (; j < n; j++) {
        if (text[j] === '[') depth++;
        else if (text[j] === ']') depth--;
        else if (text[j] === '>' && depth <= 0) break;
      }
      i = j + 1;
    } else if (text[lt + 1] === '/') {
      const end = text.indexOf('>', lt);
      if (end < 0) throw new XmlError('Etiqueta de cierre sin terminar.');
      const name = local(text.slice(lt + 2, end).trim());
      const top = stack.pop();
      if (!top || top === root || top.name !== name) throw new XmlError(`Cierre </${name}> inesperado.`);
      i = end + 1;
    } else {
      // Etiqueta de apertura: nombre, atributos y si se cierra sola.
      let j = lt + 1;
      while (j < n && !/[\s/>]/.test(text[j])) j++;
      const el: XmlElement = { name: local(text.slice(lt + 1, j)), attrs: {}, children: [] };
      for (;;) {
        while (j < n && /\s/.test(text[j])) j++;
        if (text[j] === '>' || text.startsWith('/>', j)) break;
        const eq = text.indexOf('=', j);
        if (eq < 0) throw new XmlError(`Atributo mal formado en <${el.name}>.`);
        const attr = local(text.slice(j, eq).trim());
        let q = eq + 1;
        while (/\s/.test(text[q])) q++;
        const quote = text[q];
        if (quote !== '"' && quote !== "'") throw new XmlError(`Atributo sin comillas en <${el.name}>.`);
        const close = text.indexOf(quote, q + 1);
        if (close < 0) throw new XmlError(`Atributo sin cerrar en <${el.name}>.`);
        el.attrs[attr] = decode(text.slice(q + 1, close));
        j = close + 1;
      }
      stack[stack.length - 1].children.push(el);
      if (text.startsWith('/>', j)) i = j + 2;
      else { stack.push(el); i = j + 1; }
    }
  }
  if (stack.length !== 1) throw new XmlError(`Falta cerrar <${stack[stack.length - 1].name}>.`);
  const top = root.children.find((c): c is XmlElement => typeof c !== 'string');
  if (!top) throw new XmlError('El documento no tiene elemento raíz.');
  return top;

  function pushText(t: string) {
    if (stack.length > 1) stack[stack.length - 1].children.push(decode(t));
  }
}

/** Primer hijo con ese nombre. */
export const child = (el: XmlElement | undefined, name: string): XmlElement | undefined =>
  el?.children.find((c): c is XmlElement => typeof c !== 'string' && c.name === name);

/** Todos los hijos con ese nombre. */
export const childrenOf = (el: XmlElement | undefined, name: string): XmlElement[] =>
  (el?.children ?? []).filter((c): c is XmlElement => typeof c !== 'string' && c.name === name);

/** Texto de un elemento y sus descendientes, sin el marcado. */
export function textOf(el: XmlElement | undefined): string {
  if (!el) return '';
  return el.children.map((c) => (typeof c === 'string' ? c : textOf(c))).join('');
}
