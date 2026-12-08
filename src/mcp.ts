// Servidor MCP de koma (`koma mcp`, por la entrada y salida estándar): herramientas para que una IA
// (Claude Desktop, Claude Code…) prepare cómics con koma-js: abrir, ver las páginas con las viñetas y
// los bocadillos marcados, detectarlos y corregirlos, leer el texto con OCR, revisarlo, traducir,
// completar la ficha y el índice, calcular la profundidad para el paralaje, validar y guardar. Lo pesado
// (detectar, OCR, profundidad) lo hace koma-js; la IA
// revisa a ojo y corrige. Las páginas se numeran desde 1 y las coordenadas van en proporción de la
// página (0–1), como en la especificación Koma.
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import jpeg from 'jpeg-js';
import { canonicalLang } from './lang.ts';
import { nodeDecoder } from './node.ts';
import type { Pixels } from './pixels.ts';
import { resizeArea } from './transform.ts';
import { renderOverlay } from './overlay.ts';
import { orderPanels } from './panels.ts';
import { autoCuts, cutCrosses, defaultMaxHeight, fitCuts, planRecut, stripCuts, stripSpans, type StripCut } from './recut.ts';
import { extent, stripLayout } from './geometry.ts';
import type { ContentsEntry, Manifest, Shape, TextRegion } from './types.ts';
import {
  addTranslation, allTexts, clearDepth, computeDepth, depthOf, depthState, reviewTranslation, detectPanelsIn, detectTextsIn, linkTexts, newId,
  ocrTexts, openWorkspace, orderTexts, pagePixels, recutStrip, roundShape, saveWorkspace, suggestedOutput, transcription, type Workspace,
} from './workspace.ts';
import type { OcrEngine } from './ocr-node.ts';
import type { DepthEngine } from './depth-node.ts';

const INSTRUCTIONS = `Herramientas para preparar cómics, mangas y webtoons en formato Koma (CBZ con viñetas, regiones de texto y traducciones).

Flujo habitual:
1. abrir_comic con la ruta del archivo (CBZ, carpeta de imágenes, CBR, PDF, EPUB…).
   Para hacer de una vez lo automático (viñetas, textos, OCR y, si se pide, profundidad): preparar_paginas, repitiéndola hasta que diga terminado; después revisa y corrige como en los pasos siguientes.
2. detectar_vinetas en todo el cómic; después, ver_pagina con marcas «vinetas» y corregir con fijar_vinetas lo que no cuadre (viñetas partidas, unidas, que faltan, orden de lectura).
3. detectar_textos (por defecto con el modelo de detección de texto, que encuentra también cartelas oscuras, texto suelto y onomatopeyas; dónde se ejecuta, con ver_motores); ver_pagina con marcas «textos» y corregir con fijar_textos (bocadillos que faltan, que sobran —sobre todo caras y dibujo marcados como bocadillo— o mal ajustados; cartelas, carteles y onomatopeyas también son textos, incluidas las pequeñas). Un bocadillo, una región: si la detección une dos bocadillos pegados (o un globo doble), sepáralos.
   En una tira vertical (webtoon), con las viñetas y los textos ya revisados: ver_tira y, si algún corte entre tramos parte una viñeta o un texto, o hay tramos demasiado altos, cortar_tira (antes de calcular la profundidad). Las páginas se renumeran: vuelve a mirarlas con ver_pagina.
4. leer_ocr (indica el idioma de las imágenes si el cómic no tiene transcripción; en español revisa con diccionario lo leído); revisar con ver_textos —y revisar_textos para lo corregido a mano— y corregir con escribir_textos en la transcripción. Revisa cada texto de cerca, con la zona de ver_pagina, y no a partir de la página entera: ahí se leen mal los signos y las letras parecidas.
   La transcripción es lo que pone en la imagen, letra a letra y signo a signo: no corrijas al rotulista (si pone «SI» sin tilde o «¿¡», se deja así), no añadas ni quites signos («¡¿…?!», «...», «..», «:», «~», «—»), conserva las letras repetidas tal cual («¿QUÉEE?», «UUUUUH...») y no cambies palabras que parezcan erratas sin mirarlas («LITERATURA» no es «LITERALMENTE»). Une las líneas y las palabras partidas con guion de final de línea. Las mayúsculas, como en la imagen.
   Onomatopeyas: si la edición rotula la traducción junto a la original (japonesa, coreana…), marca la traducción como región sfx con su texto, y la original solo si no tiene traducción, escrita tal cual en su escritura.
5. Traducir: anadir_traduccion con el idioma de destino y escribir_textos con la traducción de cada texto. Traduce como un traductor de cómic: tono de cada personaje, nombres coherentes, frases repartidas entre bocadillos, onomatopeyas adaptadas.
6. editar_ficha y editar_indice si hace falta.
7. Si se pide paralaje: calcular_profundidad, con las viñetas y los textos ya revisados (cada viñeta se calcula por separado y los textos quedan quietos; si después cambian, el mapa queda desactualizado y hay que recalcularlo). Comprueba con ver_profundidad que las figuras salen más claras (cerca) que el fondo.
8. validar; guardar.

Convenciones: las páginas se numeran desde 1. Las formas van en proporción de la página (0–1): {"type":"rect","x","y","w","h"}, {"type":"ellipse","cx","cy","rx","ry"} o {"type":"polygon","points":[[x,y],…]}. En ver_pagina, las viñetas salen en rojo y los textos en azul, numerados en orden de lectura; la respuesta trae también sus ids y formas. Revisa siempre a ojo lo detectado: es automático y se equivoca. Para ver un detalle, usa la zona de ver_pagina. Nada se guarda en el disco hasta llamar a guardar.`;

const comics = new Map<string, Workspace>();
const engines = new Map<string, OcrEngine>();
const detEngines = new Map<string, import('./textdet-node.ts').TextDetEngine>();
/** Motor de detección de texto (uno por dispositivo pedido, reutilizado). */
async function textDet(device: 'auto' | 'gpu' | 'cpu', remeasure = false) {
  let e = detEngines.get(device);
  if (!e) {
    const { textDetEngine } = await import('./textdet-node.ts');
    e = await textDetEngine({ device, remeasure, onFallback: (m) => depthNotes.push(m) });
    detEngines.set(device, e);
  }
  return e;
}
/** Motor de OCR de un idioma (reutilizado). */
async function ocrFor(lang: string) {
  let engine = engines.get(lang);
  if (!engine) {
    const { ocrEngine } = await import('./ocr-node.ts');
    engine = await ocrEngine(lang);
    engines.set(lang, engine);
  }
  return engine;
}
let depthEngineP: Promise<DepthEngine> | undefined;
/** Avisos del motor de profundidad (la GPU falló y se pasó a la CPU…), para la próxima respuesta. */
const depthNotes: string[] = [];
const DEPTH_LABEL = { none: 'sin mapa', ok: 'al día', stale: 'desactualizado' } as const;

function getComic(id: string): Workspace {
  const ws = comics.get(id);
  if (!ws) throw new Error(`No hay ningún cómic abierto con el id «${id}». Ábrelo con abrir_comic.`);
  return ws;
}
function pageIndex(ws: Workspace, n: number) {
  if (!Number.isInteger(n) || n < 1 || n > ws.manifest.pages.length) throw new Error(`La página ${n} no existe: el cómic tiene ${ws.manifest.pages.length} (se numeran desde 1).`);
  return n - 1;
}
const pagesArg = (ws: Workspace, list?: number[]) => (list?.length ? list.map((n) => pageIndex(ws, n)) : ws.manifest.pages.map((_, i) => i));

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: typeof data === 'string' ? data : JSON.stringify(data) }] });
const fail = (e: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(e as Error).message}` }], isError: true });
/** Envuelve una herramienta: los errores se devuelven como texto a la IA (no rompen la conexión). */
function tool<A>(fn: (args: A) => Promise<{ content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[]; isError?: boolean }>) {
  return async (args: A) => { try { return await fn(args); } catch (e) { return fail(e); } };
}

function summary(ws: Workspace, id: string) {
  const m = ws.manifest;
  const total = m.pages.reduce((n, p) => n + (p.texts?.length ?? 0), 0);
  return {
    comic: id,
    nombre: basename(ws.path),
    era_koma: ws.isKoma,
    paginas: m.pages.length,
    sentido: m.metadata?.readingDirection ?? 'ltr',
    disposicion: m.metadata?.layout ?? 'paged',
    vinetas: m.pages.reduce((n, p) => n + (p.panels?.length ?? 0), 0),
    textos: total,
    paginas_sin_vinetas: m.pages.flatMap((p, i) => (p.panels?.length ? [] : [i + 1])),
    paginas_sin_textos: m.pages.flatMap((p, i) => (p.texts?.length ? [] : [i + 1])),
    profundidad: {
      con_mapa: m.pages.filter((p) => p.depth).length,
      desactualizadas: m.pages.flatMap((_, i) => (depthState(ws, i) === 'stale' ? [i + 1] : [])),
    },
    traducciones: (m.translations ?? []).map((r) => ({ id: r.id, idioma: r.lang, tipo: r.lettering === 'image' ? 'transcripción (texto de las imágenes)' : 'traducción', ...(r.label ? { nombre: r.label } : {}), escritos: `${Object.keys(ws.translations[r.id]?.texts ?? {}).length} de ${total}` })),
    ficha: m.metadata ?? {},
    indice: m.contents ?? [],
    avisos: ws.warnings,
  };
}

function pageInfo(ws: Workspace, i: number, tr?: string) {
  const pg = ws.manifest.pages[i];
  const panels = pg.panels ?? [];
  const orig = ws.manifest.translations?.find((r) => r.lettering === 'image');
  return {
    pagina: i + 1, id: pg.id, ancho: pg.width, alto: pg.height, profundidad: DEPTH_LABEL[depthState(ws, i)],
    vinetas: panels.map((v, k) => ({ n: k + 1, id: v.id, forma: v.shape })),
    textos: (pg.texts ?? []).map((t, k) => ({
      n: k + 1, id: t.id, tipo: t.kind, forma: t.shape,
      ...(t.panel ? { vineta: panels.findIndex((v) => v.id === t.panel) + 1 } : {}),
      ...(orig && ws.translations[orig.id]?.texts[t.id] ? { original: ws.translations[orig.id].texts[t.id] } : {}),
      ...(tr && tr !== orig?.id && ws.translations[tr]?.texts[t.id] ? { traduccion: ws.translations[tr].texts[t.id] } : {}),
    })),
  };
}

/** Id de traducción a partir de un id o un idioma. */
function translationId(ws: Workspace, key: string) {
  const refs = ws.manifest.translations ?? [];
  const ref = refs.find((r) => r.id === key) ?? refs.find((r) => r.lang === canonicalLang(key));
  if (!ref) throw new Error(`No hay ninguna traducción «${key}». Hay: ${refs.map((r) => `${r.id} (${r.lang})`).join(', ') || 'ninguna'}. Añádela con anadir_traduccion.`);
  return ref.id;
}

/** Quita de las traducciones los textos de regiones que ya no existen (S3). */
function dropTexts(ws: Workspace, ids: string[]) {
  for (const f of Object.values(ws.translations)) for (const id of ids) delete f.texts[id];
}

export async function serveMcp() {
  let sdk: { McpServer: typeof import('@modelcontextprotocol/sdk/server/mcp.js').McpServer; StdioServerTransport: typeof import('@modelcontextprotocol/sdk/server/stdio.js').StdioServerTransport; z: typeof import('zod').z };
  try {
    const [{ McpServer }, { StdioServerTransport }, { z }] = await Promise.all([import('@modelcontextprotocol/sdk/server/mcp.js'), import('@modelcontextprotocol/sdk/server/stdio.js'), import('zod')]);
    sdk = { McpServer, StdioServerTransport, z };
  } catch {
    console.error('Para el servidor MCP hacen falta @modelcontextprotocol/sdk y zod (npm install @modelcontextprotocol/sdk zod).');
    process.exit(1);
  }
  const { McpServer, StdioServerTransport, z } = sdk;
  const server = new McpServer({ name: 'koma', version: '0.1.0' }, { instructions: INSTRUCTIONS });

  const Shape = z.union([
    z.object({ type: z.literal('rect'), x: z.number(), y: z.number(), w: z.number(), h: z.number() }),
    z.object({ type: z.literal('ellipse'), cx: z.number(), cy: z.number(), rx: z.number(), ry: z.number() }),
    // Cada punto, [x, y], como lista de dos números y no como tupla: el esquema de las tuplas («items» con
    // una lista) hace que algunos clientes (Codex) descarten la herramienta entera.
    z.object({ type: z.literal('polygon'), points: z.array(z.array(z.number()).length(2).transform((p) => p as [number, number])).min(3) }),
  ]).describe('Forma en proporción de la página (0–1)');
  const comic = z.string().describe('Id del cómic abierto (lo da abrir_comic)');
  const pages = z.array(z.number().int()).optional().describe('Páginas (desde 1); si se omite, todas');

  server.registerTool('abrir_comic', {
    title: 'Abrir un cómic',
    description: 'Abre un cómic para trabajar con él: un CBZ (Koma o no), una carpeta de imágenes, un CBR, un PDF, un EPUB, un ACBF… Devuelve su id y un resumen.',
    inputSchema: {
      ruta: z.string().describe('Ruta del archivo o carpeta'),
      sentido: z.enum(['ltr', 'rtl']).optional().describe('Sentido de lectura si no lo dice el archivo (rtl para manga)'),
      idioma: z.string().optional().describe('Idioma del texto de las imágenes (BCP 47), si se sabe'),
    },
  }, tool(async ({ ruta, sentido, idioma }: { ruta: string; sentido?: 'ltr' | 'rtl'; idioma?: string }) => {
    const path = resolve(ruta);
    if (!existsSync(path)) throw new Error(`No existe ${path}.`);
    const ws = await openWorkspace(path, { ...(sentido ? { rtl: sentido === 'rtl' } : {}), ...(idioma ? { lang: idioma } : {}) });
    const base = basename(path).replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 30) || 'comic';
    let id = base, n = 2;
    while (comics.has(id)) id = `${base}-${n++}`;
    comics.set(id, ws);
    if (idioma && !ws.manifest.translations?.some((r) => r.lettering === 'image')) transcription(ws, idioma);
    return ok(summary(ws, id));
  }));

  server.registerTool('resumen', {
    title: 'Resumen del cómic',
    description: 'Estado del cómic: páginas, viñetas, textos, páginas sin viñetas o sin textos, traducciones y cuánto llevan, ficha e índice.',
    inputSchema: { comic },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c }: { comic: string }) => ok(summary(getComic(c), c))));

  server.registerTool('ver_pagina', {
    title: 'Ver una página',
    description: 'Imagen de una página (o de una zona) con las viñetas (rojo) y los textos (azul) dibujados y numerados en orden de lectura, y la lista de sus ids, formas y textos. Úsala para revisar lo detectado.',
    inputSchema: {
      comic, pagina: z.number().int().describe('Página (desde 1)'),
      marcas: z.enum(['todo', 'vinetas', 'textos', 'nada']).optional().describe('Qué dibujar encima (por defecto, todo)'),
      zona: z.object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() }).optional().describe('Zona de la página (0–1) para ver un detalle'),
      tamano: z.number().int().min(300).max(2400).optional().describe('Lado mayor de la imagen en píxeles (por defecto 1400)'),
      traduccion: z.string().optional().describe('Id o idioma de la traducción cuyos textos se incluyen en la lista'),
    },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c, pagina, marcas, zona, tamano, traduccion }: { comic: string; pagina: number; marcas?: string; zona?: { x: number; y: number; w: number; h: number }; tamano?: number; traduccion?: string }) => {
    const ws = getComic(c);
    const i = pageIndex(ws, pagina);
    const show = ({ todo: 'both', vinetas: 'panels', textos: 'texts', nada: 'none' } as const)[(marcas ?? 'todo') as 'todo'];
    const img = renderOverlay(await pagePixels(ws, i), ws.manifest.pages[i], { show, ...(zona ? { zone: zona } : {}), maxSize: tamano ?? 1400 });
    const bytes = jpeg.encode({ data: img.data, width: img.width, height: img.height }, 82).data;
    return { content: [{ type: 'image' as const, data: Buffer.from(bytes).toString('base64'), mimeType: 'image/jpeg' }, ok(pageInfo(ws, i, traduccion ? translationId(ws, traduccion) : undefined)).content[0]] };
  }));

  server.registerTool('detectar_vinetas', {
    title: 'Detectar las viñetas',
    description: 'Detecta automáticamente las viñetas de las páginas indicadas (sustituye las que hubiera) en orden de lectura. En una tira vertical (webtoon) se analiza la tira entera. Revisa después el resultado con ver_pagina.',
    inputSchema: { comic, paginas: pages },
  }, tool(async ({ comic: c, paginas }: { comic: string; paginas?: number[] }) => {
    const ws = getComic(c);
    const r = await detectPanelsIn(ws, pagesArg(ws, paginas));
    return ok({ paginas: r.pages, vinetas: r.panels, avisos: r.warnings, por_pagina: ws.manifest.pages.map((p, i) => ({ pagina: i + 1, vinetas: p.panels?.length ?? 0 })) });
  }));

  server.registerTool('fijar_vinetas', {
    title: 'Corregir las viñetas de una página',
    description: 'Sustituye las viñetas de una página por la lista dada, en orden de lectura. Para conservar una viñeta, incluye su id; las nuevas reciben un id. Los textos se vuelven a unir a la viñeta que contiene su centro.',
    inputSchema: {
      comic, pagina: z.number().int(),
      vinetas: z.array(z.object({ id: z.string().optional(), forma: Shape })),
      ordenar: z.boolean().optional().describe('Ordenarlas automáticamente según el sentido de lectura en vez de usar el orden dado'),
    },
  }, tool(async ({ comic: c, pagina, vinetas, ordenar }: { comic: string; pagina: number; vinetas: { id?: string; forma: Shape }[]; ordenar?: boolean }) => {
    const ws = getComic(c);
    const i = pageIndex(ws, pagina);
    const pg = ws.manifest.pages[i];
    // Los ids de las viñetas quitadas no se reutilizan.
    const keep = new Set((pg.panels ?? []).map((v) => v.id));
    pg.panels = [];
    for (const v of vinetas) pg.panels.push({ id: v.id && keep.has(v.id) ? v.id : newId(ws, i, 'v', keep), shape: roundShape(v.forma) });
    if (ordenar) {
      const shapes = pg.panels.map((v) => v.shape);
      const sorted = orderPanels(shapes, ws.manifest.metadata?.readingDirection === 'rtl' ? 'rtl' : 'ltr');
      pg.panels = sorted.map((s) => pg.panels![shapes.indexOf(s)]);
    }
    if (!pg.panels.length) delete pg.panels;
    linkTexts(ws, i);
    orderTexts(ws, i);
    return ok(pageInfo(ws, i));
  }));

  server.registerTool('detectar_textos', {
    title: 'Detectar bocadillos, cartelas y demás texto',
    description: 'Detecta el texto de las páginas indicadas y añade las regiones que no se solapan con un texto ya marcado. Por defecto con el modelo de detección de texto (PP-OCRv5 det, 4,8 MB la primera vez): encuentra también cartelas oscuras, texto suelto sobre el dibujo y onomatopeyas, y descarta caras y dibujo; las regiones nuevas dudosas se comprueban leyéndolas si se sabe el idioma. Con método «clasico», solo bocadillos claros con contorno. Puede dejarse alguno o marcar algo de más: revísalo con ver_pagina.',
    inputSchema: {
      comic, paginas: pages,
      metodo: z.enum(['modelo', 'clasico']).optional().describe('modelo (por defecto) o clasico'),
      dispositivo: z.enum(['auto', 'gpu', 'cpu']).optional().describe('Dónde ejecutar el modelo: auto (por defecto: lo más rápido en este equipo, medido la primera vez), gpu o cpu'),
      idioma: z.string().optional().describe('Idioma del texto (BCP 47), para comprobar las regiones dudosas leyéndolas; si el cómic ya tiene transcripción, el suyo'),
    },
  }, tool(async ({ comic: c, paginas, metodo, dispositivo, idioma }: { comic: string; paginas?: number[]; metodo?: 'modelo' | 'clasico'; dispositivo?: 'auto' | 'gpu' | 'cpu'; idioma?: string }) => {
    const ws = getComic(c);
    let det: import('./textdet-node.ts').TextDetEngine | undefined, aviso: string | undefined;
    if (metodo !== 'clasico') {
      try { det = await textDet(dispositivo ?? 'auto'); } catch (e) { aviso = `Sin el modelo de detección de texto (${(e as Error).message}): solo bocadillos claros.`; }
    }
    const lang = ws.manifest.translations?.find((r) => r.lettering === 'image')?.lang ?? idioma;
    const ocr = det && lang ? await ocrFor(lang).catch(() => undefined) : undefined;
    const r = await detectTextsIn(ws, pagesArg(ws, paginas), undefined, { ...(det ? { det, ...(ocr ? { ocr } : {}) } : {}) });
    return ok({
      paginas: r.pages, nuevos: r.added,
      motor: det ? { metodo: 'modelo', dispositivo: det.backend === 'gpu' ? 'GPU' : 'CPU', por_que: det.why, comprobadas_con_ocr: !!ocr } : { metodo: 'clasico' },
      ...(aviso || depthNotes.length ? { avisos: [...(aviso ? [aviso] : []), ...depthNotes.splice(0)] } : {}),
      por_pagina: ws.manifest.pages.map((p, i) => ({ pagina: i + 1, textos: p.texts?.length ?? 0 })),
    });
  }));

  // --- Preparar las páginas automáticamente ------------------------------------------------------
  /** Milisegundos por página normal de cada tarea (en Node), por defecto y lo medido en este equipo. */
  const PREP_MS: Record<string, number> = { vinetas: 150, 'textos-gpu': 400, 'textos-cpu': 450, ocr: 1200, 'profundidad-gpu': 600, 'profundidad-cpu': 1000 };
  const prepFile = async () => join((await import('./ocr-node.ts')).komaCacheDir(), 'preparar.json');
  const prepMeasured = async (): Promise<Record<string, number>> => { try { return JSON.parse(await (await import('node:fs/promises')).readFile(await prepFile(), 'utf8')); } catch { return {}; } };
  async function prepRecord(key: string, ms: number, units: number) {
    if (!units || ms <= 0) return;
    const m = await prepMeasured(), per = ms / units;
    m[key] = Math.round(m[key] === undefined ? per : m[key] * 0.5 + per * 0.5);
    const fs = await import('node:fs/promises');
    await fs.mkdir(join(await prepFile(), '..'), { recursive: true });
    await fs.writeFile(await prepFile(), JSON.stringify(m, null, 1));
  }
  /** Una página de cómic cuenta 1; un tramo alto de webtoon, varias (alto / ancho / 1,45). */
  const units = (ws: Workspace, list: number[]) => list.reduce((n, i) => n + Math.max(1, ws.manifest.pages[i].height / ws.manifest.pages[i].width / 1.45), 0);
  type Task = 'vinetas' | 'textos' | 'ocr' | 'profundidad';
  /** Regiones ya leídas con OCR en este cómic, aunque no saliera nada (dibujo marcado como bocadillo): no se repiten. */
  const ocrTried = new WeakMap<Workspace, Set<string>>();
  const TASKS: Task[] = ['vinetas', 'textos', 'ocr', 'profundidad'];
  /** Páginas en que queda por hacer cada tarea (lo ya hecho se salta). */
  function pendingFor(ws: Workspace, t: Task, list: number[], lang?: string): number[] {
    const pg = ws.manifest.pages;
    if (t === 'vinetas') return ws.manifest.metadata?.layout === 'scrolled' ? (list.some((i) => !pg[i].panels?.length) ? list : []) : list.filter((i) => !pg[i].panels?.length);
    if (t === 'textos') return list.filter((i) => !pg[i].texts?.length);
    if (t === 'ocr') {
      const ref = ws.manifest.translations?.find((r) => r.lettering === 'image' && (!lang || r.lang === canonicalLang(lang)));
      const has = (id: string) => !!(ref && ws.translations[ref.id]?.texts[id]);
      const tried = ocrTried.get(ws);
      return list.filter((i) => (pg[i].texts ?? []).some((x) => !has(x.id) && !tried?.has(x.id)));
    }
    return list.filter((i) => depthState(ws, i) !== 'ok');
  }

  server.registerTool('preparar_paginas', {
    title: 'Preparar las páginas automáticamente',
    description: 'Hace de una vez el primer trabajo automático en todo el cómic (o en las páginas indicadas): viñetas, textos (con el modelo de detección), OCR y profundidad, en ese orden y saltándose lo ya hecho. Trabaja como mucho max_segundos por llamada y dice lo que queda: vuelve a llamarla igual hasta que diga terminado. Con solo_estimar, dice cuánto tardaría sin hacer nada. Después revisa página a página con ver_pagina y corrige: lo automático se equivoca.',
    inputSchema: {
      comic, paginas: pages,
      tareas: z.array(z.enum(['vinetas', 'textos', 'ocr', 'profundidad'])).optional().describe('Qué hacer; por defecto viñetas, textos y ocr (la profundidad va mejor con las viñetas y los textos ya revisados)'),
      idioma: z.string().optional().describe('Idioma del texto de las imágenes (BCP 47), para el OCR; si el cómic ya tiene transcripción, el suyo'),
      dispositivo: z.enum(['auto', 'gpu', 'cpu']).optional().describe('Dónde detectar el texto (por defecto, lo más rápido en este equipo)'),
      max_segundos: z.number().int().min(10).max(1800).optional().describe('Tiempo máximo de esta llamada (por defecto 50)'),
      solo_estimar: z.boolean().optional().describe('Solo decir cuánto tardaría cada tarea, sin hacer nada'),
    },
  }, tool(async ({ comic: c, paginas, tareas, idioma, dispositivo, max_segundos, solo_estimar }: { comic: string; paginas?: number[]; tareas?: Task[]; idioma?: string; dispositivo?: 'auto' | 'gpu' | 'cpu'; max_segundos?: number; solo_estimar?: boolean }) => {
    const ws = getComic(c);
    const list = pagesArg(ws, paginas);
    const want = TASKS.filter((t) => (tareas ?? ['vinetas', 'textos', 'ocr']).includes(t));
    const lang = ws.manifest.translations?.find((r) => r.lettering === 'image')?.lang ?? idioma;
    const avisos: string[] = [];
    if (want.includes('ocr') && !lang) { avisos.push('Sin idioma del texto de las imágenes: el OCR no se hace (indícalo en idioma).'); want.splice(want.indexOf('ocr'), 1); }
    const measured = await prepMeasured();
    const speed = await (await import('./textdet-node.ts')).textDetSpeed().catch(() => undefined);
    const detKey = speed?.gpu !== undefined && speed.gpu < speed.cpu ? 'textos-gpu' : 'textos-cpu';
    const keyOf = (t: Task, depthBackend?: string) => (t === 'textos' ? detKey : t === 'profundidad' ? (depthBackend && depthBackend !== 'cpu' ? 'profundidad-gpu' : 'profundidad-cpu') : t);
    const estimate = (t: Task, todo: number[]) => Math.round((units(ws, todo) * (measured[keyOf(t)] ?? PREP_MS[keyOf(t)])) / 1000);
    // El OCR se hace sobre los textos que haya: si también se detectan, cuenta las páginas sin textos.
    const plan = want.map((t) => {
      const todo = t === 'ocr' && want.includes('textos') ? [...new Set([...pendingFor(ws, 'ocr', list, lang), ...pendingFor(ws, 'textos', list)])] : pendingFor(ws, t, list, lang);
      return { tarea: t, paginas: todo.length, segundos_aprox: estimate(t, todo) };
    });
    if (solo_estimar) return ok({ tareas: plan, total_segundos_aprox: plan.reduce((n, p) => n + p.segundos_aprox, 0), medido_en_este_equipo: Object.keys(measured).length > 0, ...(avisos.length ? { avisos } : {}) });

    const deadline = Date.now() + (max_segundos ?? 50) * 1000;
    const hecho: Record<string, unknown>[] = [];
    let stopped = false;
    for (const t of want) {
      const todo = pendingFor(ws, t, list, lang);
      if (!todo.length) continue;
      if (Date.now() >= deadline) { stopped = true; break; }
      const t0 = Date.now(), done: number[] = [];
      let result = 0, motor: string | undefined;
      if (t === 'vinetas') {
        if (ws.manifest.metadata?.layout === 'scrolled') { result = (await detectPanelsIn(ws)).panels; done.push(...todo); }
        else for (const i of todo) { if (done.length && Date.now() >= deadline) { stopped = true; break; } result += (await detectPanelsIn(ws, [i])).panels; done.push(i); }
      } else if (t === 'textos') {
        let det: import('./textdet-node.ts').TextDetEngine | undefined;
        try { det = await textDet(dispositivo ?? 'auto'); motor = det.backend === 'gpu' ? 'GPU' : 'CPU'; } catch (e) { avisos.push(`Sin el modelo de detección de texto (${(e as Error).message}): solo bocadillos claros.`); }
        const ocr = det && lang ? await ocrFor(lang).catch(() => undefined) : undefined;
        let lh: number | undefined;
        for (const i of todo) {
          // Cada tarea que empieza hace al menos una página: si no, cargar un motor lento se comería la tanda.
          if (done.length && Date.now() >= deadline) { stopped = true; break; }
          const r = await detectTextsIn(ws, [i], undefined, { ...(det ? { det, ...(ocr ? { ocr } : {}) } : {}), ...(lh ? { letterHeight: lh } : {}) });
          lh = r.letterHeight; result += r.added; done.push(i);
        }
      } else if (t === 'ocr') {
        const engine = await ocrFor(lang!);
        const { loadLexicon } = await import('./ocr-node.ts');
        const lexicon = await loadLexicon(lang!)?.catch(() => undefined);
        for (const i of todo) {
          // Cada tarea que empieza hace al menos una página: si no, cargar un motor lento se comería la tanda.
          if (done.length && Date.now() >= deadline) { stopped = true; break; }
          const res = await ocrTexts(ws, engine, { pages: [i], ...(lexicon ? { lexicon } : {}) });
          const tried = ocrTried.get(ws) ?? new Set<string>();
          for (const r of res) tried.add(r.id);
          ocrTried.set(ws, tried);
          result += res.filter((r) => r.text).length; done.push(i);
        }
      } else {
        if (!depthEngineP) {
          const { depthEngine } = await import('./depth-node.ts');
          depthEngineP = depthEngine({ onFallback: (m) => depthNotes.push(m) });
          depthEngineP.catch(() => { depthEngineP = undefined; });
        }
        const engine = await depthEngineP;
        motor = engine.backend === 'cpu' ? 'CPU' : 'GPU';
        for (const i of todo) {
          // Cada tarea que empieza hace al menos una página: si no, cargar un motor lento se comería la tanda.
          if (done.length && Date.now() >= deadline) { stopped = true; break; }
          result += (await computeDepth(ws, engine, { pages: [i] })).length; done.push(i);
        }
      }
      const ms = Date.now() - t0;
      await prepRecord(keyOf(t, motor === 'GPU' ? 'gpu' : 'cpu'), ms, units(ws, done)).catch(() => {});
      const label = { vinetas: 'viñetas', textos: 'regiones de texto nuevas', ocr: 'textos leídos', profundidad: 'mapas de profundidad' }[t];
      hecho.push({ tarea: t, paginas: done.length, [label]: result, segundos: Math.round(ms / 100) / 10, ...(motor ? { dispositivo: motor } : {}) });
      if (stopped) break;
    }
    const quedan = want.map((t) => ({ tarea: t, paginas: pendingFor(ws, t, list, lang).length })).filter((q) => q.paginas);
    const terminado = !quedan.length;
    return ok({
      hecho, terminado,
      ...(terminado ? {} : { quedan, segundos_restantes_aprox: quedan.reduce((n, q) => n + estimate(q.tarea, pendingFor(ws, q.tarea, list, lang)), 0) }),
      ...(avisos.length || depthNotes.length ? { avisos: [...avisos, ...depthNotes.splice(0)] } : {}),
      siguiente: terminado ? 'Revisa página a página con ver_pagina y corrige lo que haga falta (fijar_vinetas, fijar_textos, escribir_textos).' : 'Vuelve a llamar a preparar_paginas igual para seguir donde se quedó.',
    });
  }));

  server.registerTool('ver_motores', {
    title: 'Dónde se ejecuta cada cosa',
    description: 'Motores de este equipo: detección de texto (GPU o CPU, y lo medido para elegir en «automático»), OCR (CPU) y profundidad. Con volver_a_medir, mide otra vez qué es más rápido para la detección de texto (por ejemplo, tras cambiar de equipo o de controlador).',
    inputSchema: { volver_a_medir: z.boolean().optional() },
  }, tool(async ({ volver_a_medir }: { volver_a_medir?: boolean }) => {
    const { textDetSpeed } = await import('./textdet-node.ts');
    if (volver_a_medir) { await detEngines.get('auto')?.close(); detEngines.delete('auto'); await textDet('auto', true); }
    const speed = await textDetSpeed().catch(() => undefined);
    const auto = detEngines.get('auto');
    const { detectNodeDepthDevice } = await import('./depth-node.ts');
    const dev = await detectNodeDepthDevice().catch(() => undefined);
    return ok({
      deteccion_de_texto: { modelo: 'PP-OCRv5 mobile det', medido_ms_por_pagina: speed ?? 'aún sin medir (se mide al detectar por primera vez en automático)', ...(auto ? { automatico: `${auto.backend === 'gpu' ? 'GPU' : 'CPU'}: ${auto.why}` } : {}) },
      ocr: { dispositivo: 'CPU', idiomas_cargados: [...engines.keys()] },
      profundidad: dev ? { gpu: dev.gpu?.name ?? `no (${dev.gpuWhy ?? 'no disponible'})`, nucleos: dev.cores, memoria_gb: dev.memory } : 'sin onnxruntime-node',
    });
  }));

  server.registerTool('fijar_textos', {
    title: 'Corregir los textos de una página',
    description: 'Sustituye las regiones de texto de una página por la lista dada. Para conservar una (y lo que dice en cada traducción), incluye su id; las nuevas reciben un id. Las que no estén se borran con sus textos. Tipos: speech (diálogo), thought (pensamiento), shout (grito), whisper (susurro), caption (cartela), narration, sfx (onomatopeya), sign (cartel), other.',
    inputSchema: {
      comic, pagina: z.number().int(),
      textos: z.array(z.object({ id: z.string().optional(), tipo: z.string().optional(), forma: Shape })),
      ordenar: z.boolean().optional().describe('Ordenarlos por viñeta y sentido de lectura (por defecto, sí)'),
    },
  }, tool(async ({ comic: c, pagina, textos, ordenar }: { comic: string; pagina: number; textos: { id?: string; tipo?: string; forma: Shape }[]; ordenar?: boolean }) => {
    const ws = getComic(c);
    const i = pageIndex(ws, pagina);
    const pg = ws.manifest.pages[i];
    const old = new Map((pg.texts ?? []).map((t) => [t.id, t]));
    const reserved = new Set(old.keys());
    const next: TextRegion[] = [];
    for (const t of textos) {
      const prev = t.id ? old.get(t.id) : undefined;
      // Los ids de los textos quitados no se reutilizan (sus traducciones se borran).
      next.push({ ...(prev ?? {}), id: prev ? prev.id : newId(ws, i, 't', reserved), kind: t.tipo ?? prev?.kind ?? 'speech', shape: roundShape(t.forma) });
      if (prev) old.delete(prev.id);
      pg.texts = next; // para que newId vea los ya asignados
    }
    pg.texts = next;
    dropTexts(ws, [...old.keys()]);
    if (!pg.texts.length) delete pg.texts;
    linkTexts(ws, i);
    if (ordenar !== false) orderTexts(ws, i);
    return ok({ ...pageInfo(ws, i), borrados: [...old.keys()] });
  }));

  server.registerTool('leer_ocr', {
    title: 'Leer el texto con OCR',
    description: 'Lee con OCR (PP-OCRv5, en este equipo) el texto de las regiones y lo escribe en la transcripción (el texto de las imágenes). Por defecto, solo las que aún no tienen texto. Devuelve lo leído con su seguridad (0–1): revisa sobre todo las de poca seguridad, y corrige con escribir_textos.',
    inputSchema: {
      comic, idioma: z.string().optional().describe('Idioma del texto de las imágenes (BCP 47); si el cómic ya tiene transcripción, el suyo'),
      paginas: pages, regiones: z.array(z.string()).optional().describe('Ids de regiones concretas'),
      releer: z.boolean().optional().describe('Volver a leer también las que ya tienen texto'),
      diccionario: z.boolean().optional().describe('En español, revisar lo leído con diccionario (por defecto, sí): corrige lo claro y señala las palabras desconocidas'),
    },
  }, tool(async ({ comic: c, idioma, paginas, regiones, releer, diccionario }: { comic: string; idioma?: string; paginas?: number[]; regiones?: string[]; releer?: boolean; diccionario?: boolean }) => {
    const ws = getComic(c);
    const lang = ws.manifest.translations?.find((r) => r.lettering === 'image')?.lang ?? idioma;
    if (!lang) throw new Error('Indica el idioma del texto de las imágenes (idioma).');
    const engine = await ocrFor(lang);
    const { loadLexicon } = await import('./ocr-node.ts');
    const lexicon = diccionario === false ? undefined : await loadLexicon(lang);
    const res = await ocrTexts(ws, engine, { pages: paginas?.length ? pagesArg(ws, paginas) : undefined, regions: regiones, force: releer, ...(lexicon ? { lexicon } : {}) });
    return ok({
      leidos: res.filter((r) => r.text).length, sin_texto: res.filter((r) => !r.text).map((r) => r.id),
      ...(lexicon ? { diccionario: { corregidos: res.filter((r) => r.fixes?.length).length, con_palabras_desconocidas: res.filter((r) => r.unknown?.length).length } } : {}),
      textos: res.map((r) => ({ pagina: r.page + 1, id: r.id, texto: r.text, seguridad: r.confidence, ...(r.fixes ? { corregido: r.fixes.map((f) => `${f.from} → ${f.to}`) } : {}), ...(r.unknown ? { desconocidas: r.unknown } : {}) })),
    });
  }));

  server.registerTool('revisar_textos', {
    title: 'Revisar con diccionario',
    description: 'Revisa con diccionario los textos en español de una traducción (por defecto, la transcripción): correcciones claras de lectura (acentos, letras confundidas o sobrantes, «¡» leído como «I») y palabras que no están en el diccionario. Con aplicar, escribe las correcciones. Las palabras desconocidas pueden ser nombres o coloquialismos: decide tú mirando la página.',
    inputSchema: {
      comic, traduccion: z.string().optional().describe('Id o idioma de la traducción (por defecto, la transcripción)'), paginas: pages,
      aplicar: z.boolean().optional().describe('Escribir las correcciones claras (por defecto, solo se señalan)'),
    },
  }, tool(async ({ comic: c, traduccion, paginas, aplicar }: { comic: string; traduccion?: string; paginas?: number[]; aplicar?: boolean }) => {
    const ws = getComic(c);
    const id = traduccion ? translationId(ws, traduccion) : ws.manifest.translations?.find((r) => r.lettering === 'image')?.id;
    if (!id) throw new Error('El cómic no tiene transcripción: indica la traducción.');
    const lang = ws.manifest.translations!.find((r) => r.id === id)!.lang;
    const { loadLexicon } = await import('./ocr-node.ts');
    const lexicon = await loadLexicon(lang);
    if (!lexicon) throw new Error(`De momento solo hay diccionario para español (esta traducción es ${lang}).`);
    const res = reviewTranslation(ws, id, lexicon, { pages: paginas?.length ? pagesArg(ws, paginas) : undefined, apply: aplicar });
    return ok({ traduccion: id, aplicado: !!aplicar, revisados: res.length, textos: res.map((r) => ({ pagina: r.page + 1, id: r.id, texto: r.text, ...(r.fixed ? { corregido: r.fixed, cambios: r.fixes.map((f) => `${f.from} → ${f.to}`) } : {}), ...(r.unknown.length ? { desconocidas: r.unknown } : {}) })) });
  }));

  server.registerTool('ver_textos', {
    title: 'Ver los textos',
    description: 'Lista los textos de las páginas indicadas en orden de lectura: id, tipo, viñeta, el original (transcripción) y, si se pide, la traducción.',
    inputSchema: { comic, traduccion: z.string().optional().describe('Id o idioma de la traducción'), paginas: pages },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c, traduccion, paginas }: { comic: string; traduccion?: string; paginas?: number[] }) => {
    const ws = getComic(c);
    const tr = traduccion ? translationId(ws, traduccion) : undefined;
    return ok(pagesArg(ws, paginas).map((i) => { const p = pageInfo(ws, i, tr); return { pagina: p.pagina, textos: p.textos.map(({ forma: _, ...t }) => t) }; }));
  }));

  server.registerTool('escribir_textos', {
    title: 'Escribir textos',
    description: 'Escribe lo que dicen las regiones en una traducción (o en la transcripción): {id de región: texto}. Un texto vacío lo borra. En la transcripción, lo que pone en la imagen letra a letra y signo a signo, sin corregir al rotulista.',
    inputSchema: { comic, traduccion: z.string().describe('Id o idioma de la traducción (la transcripción también vale)'), textos: z.record(z.string(), z.string()) },
  }, tool(async ({ comic: c, traduccion, textos }: { comic: string; traduccion: string; textos: Record<string, string> }) => {
    const ws = getComic(c);
    const id = translationId(ws, traduccion);
    const known = new Set(allTexts(ws).map((x) => x.t.id));
    const bad = Object.keys(textos).filter((k) => !known.has(k));
    if (bad.length) throw new Error(`No existen estas regiones: ${bad.join(', ')}.`);
    const f = ws.translations[id];
    for (const [k, v] of Object.entries(textos)) { if (v.trim()) f.texts[k] = v; else delete f.texts[k]; }
    return ok({ traduccion: id, escritos: Object.keys(textos).length, total: `${Object.keys(f.texts).length} de ${known.size}` });
  }));

  server.registerTool('anadir_traduccion', {
    title: 'Añadir una traducción',
    description: 'Añade una traducción (o la transcripción del texto de las imágenes, si no la hay). Devuelve su id para escribir_textos.',
    inputSchema: {
      comic, idioma: z.string().describe('Idioma (BCP 47: es-ES, es-419, en, fr, pt-BR…)'),
      nombre: z.string().optional().describe('Para distinguirla de otras del mismo idioma'),
      transcripcion: z.boolean().optional().describe('Es el texto rotulado en las imágenes, no una traducción'),
      procedencia: z.enum(['human', 'machine']).optional().describe('machine si es traducción automática sin revisar'),
      herramienta: z.string().optional().describe('Con procedencia machine: el modelo o motor que la hizo'),
    },
  }, tool(async ({ comic: c, idioma, nombre, transcripcion, procedencia, herramienta }: { comic: string; idioma: string; nombre?: string; transcripcion?: boolean; procedencia?: 'human' | 'machine'; herramienta?: string }) => {
    const ws = getComic(c);
    const from = ws.manifest.translations?.find((r) => r.lettering === 'image')?.id;
    const source = transcripcion ? { type: 'original' as const } : procedencia === 'machine'
      ? { type: 'machine' as const, ...(from ? { from } : {}), tool: herramienta ?? 'IA' } : { type: 'human' as const, ...(from ? { from } : {}) };
    const ref = addTranslation(ws, { lang: idioma, ...(nombre ? { label: nombre } : {}), lettering: transcripcion ? 'image' : 'text', source });
    return ok({ id: ref.id, idioma: ref.lang, tipo: ref.lettering === 'image' ? 'transcripción' : 'traducción' });
  }));

  server.registerTool('editar_ficha', {
    title: 'Editar la ficha',
    description: 'Cambia los metadatos de la ficha (los campos de metadata de la especificación Koma): title y series.title ({idioma: texto}), unit ({type: volume|chapter|issue|episode|oneshot|special, number}), readingDirection (ltr|rtl), layout (paged|scrolled), categories, genres, tags, synopsis, creators… Se mezcla con lo que haya; un campo con null se quita.',
    inputSchema: { comic, ficha: z.record(z.string(), z.unknown()) },
  }, tool(async ({ comic: c, ficha }: { comic: string; ficha: Record<string, unknown> }) => {
    const ws = getComic(c);
    const md = { ...(ws.manifest.metadata ?? {}) } as Record<string, unknown>;
    for (const [k, v] of Object.entries(ficha)) { if (v === null) delete md[k]; else md[k] = v; }
    ws.manifest.metadata = md as Manifest['metadata'];
    return ok({ ficha: ws.manifest.metadata });
  }));

  server.registerTool('editar_indice', {
    title: 'Editar el índice',
    description: 'Sustituye el índice (capítulos, episodios, portada…). Cada entrada va desde su página hasta la anterior a la siguiente. Tipos: chapter, episode, cover, preface, extra, afterword, credits, other.',
    inputSchema: {
      comic,
      entradas: z.array(z.object({ tipo: z.string(), pagina: z.number().int().describe('Página donde empieza (desde 1)'), numero: z.string().optional(), titulo: z.string().optional() })),
    },
  }, tool(async ({ comic: c, entradas }: { comic: string; entradas: { tipo: string; pagina: number; numero?: string; titulo?: string }[] }) => {
    const ws = getComic(c);
    const pagesL = ws.manifest.pages;
    const lang = ws.manifest.translations?.find((r) => r.lettering === 'image')?.lang ?? 'und';
    const sorted = [...entradas].sort((a, b) => a.pagina - b.pagina);
    const used = new Set(pagesL.flatMap((p) => [p.id, ...(p.panels ?? []).map((v) => v.id), ...(p.texts ?? []).map((t) => t.id)]));
    const unique = (s: string) => { let id = s, n = 2; while (used.has(id)) id = `${s}-${n++}`; used.add(id); return id; };
    const contents: ContentsEntry[] = sorted.map((e, k) => {
      const start = pageIndex(ws, e.pagina), next = sorted[k + 1];
      const end = next ? pageIndex(ws, next.pagina) - 1 : pagesL.length - 1;
      if (end < start) throw new Error(`Dos entradas empiezan en la página ${e.pagina}.`);
      const prefix = e.tipo === 'episode' ? 'ep' : e.tipo === 'chapter' ? 'ch' : e.tipo;
      return { id: unique(e.numero ? `${prefix}-${e.numero}` : prefix), type: e.tipo, ...(e.numero ? { number: e.numero } : {}), ...(e.titulo ? { title: { [lang]: e.titulo } } : {}), start: pagesL[start].id, end: pagesL[end].id };
    });
    // Los títulos traducidos de entradas que ya no existen dejarían claves sueltas (S3).
    for (const f of Object.values(ws.translations)) { delete f.contents; delete f.contentsSynopsis; }
    if (contents.length) ws.manifest.contents = contents; else delete ws.manifest.contents;
    return ok({ indice: contents });
  }));

  server.registerTool('validar', {
    title: 'Validar',
    description: 'Comprueba el cómic con el validador de referencia de la especificación Koma (como se guardaría). Devuelve los errores y avisos.',
    inputSchema: { comic },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c }: { comic: string }) => {
    const ws = getComic(c);
    let v: typeof import('koma-validate');
    try { v = await import('koma-validate'); } catch { throw new Error('El validador (koma-validate) no está instalado junto a koma-js.'); }
    const tmp = join(tmpdir(), `koma-mcp-${process.pid}-${Date.now()}.cbz`);
    try {
      await saveWorkspace(ws, tmp);
      const r = v.validatePackage(v.openCbz(tmp));
      const issues = r.issues.map((x) => ({ nivel: x.level, regla: x.rule, donde: x.path, mensaje: x.message }));
      return ok({ valido: !issues.some((x) => x.nivel === 'error'), errores: issues.filter((x) => x.nivel === 'error').length, avisos: issues.length - issues.filter((x) => x.nivel === 'error').length, problemas: issues });
    } finally {
      await rm(tmp, { force: true });
    }
  }));

  server.registerTool('guardar', {
    title: 'Guardar',
    description: 'Guarda el cómic como CBZ Koma (koma.json, traducciones, ComicInfo.xml coherente, imágenes sin recomprimir y koma.pack con los mapas de profundidad). Por defecto, <nombre>.koma.cbz junto al original; no sobrescribe un archivo que exista salvo con sobrescribir.',
    inputSchema: { comic, ruta: z.string().optional(), sobrescribir: z.boolean().optional() },
    annotations: { destructiveHint: true },
  }, tool(async ({ comic: c, ruta, sobrescribir }: { comic: string; ruta?: string; sobrescribir?: boolean }) => {
    const ws = getComic(c);
    const out = resolve(ruta ?? suggestedOutput(ws));
    if (existsSync(out) && !sobrescribir) throw new Error(`Ya existe ${out}. Para sobrescribirlo, pide confirmación al usuario y usa sobrescribir: true, o elige otra ruta.`);
    // Se escribe aparte y se sustituye al final (también si es el archivo abierto).
    await saveWorkspace(ws, out);
    return ok({ guardado: out });
  }));

  /** Viñetas y textos que parte un corte de la tira (página desde 1 e id). */
  function crossedBy(ws: Workspace, y: number) {
    const L = stripLayout(ws.manifest.pages);
    const out: string[] = [];
    ws.manifest.pages.forEach((p, k) => {
      for (const x of [...(p.panels ?? []), ...(p.texts ?? [])]) {
        const e = extent(x.shape), top = L.starts[k] + e.y0 * L.heights[k], bottom = L.starts[k] + e.y1 * L.heights[k];
        if (top < y - 1 && bottom > y + 1) out.push(`${x.id} (página ${k + 1})`);
      }
    });
    return out;
  }
  function planSummary(ws: Workspace, cuts: StripCut[]) {
    const plan = planRecut(ws.manifest, cuts);
    const nuevos = plan.tramos.filter((t) => t.keep === undefined).length;
    return { cortes: cuts.map((c) => c.y), tramos: plan.pages.length, nuevos, conservados: plan.pages.length - nuevos, altos: plan.pages.map((p) => p.height), desbordan: plan.crossing, sin_cambios: plan.unchanged };
  }
  function scrolled(ws: Workspace) {
    if (ws.manifest.metadata?.layout !== 'scrolled') throw new Error('Este cómic no es una tira vertical (disposición «scrolled»): sus páginas no se vuelven a cortar.');
  }

  server.registerTool('ver_tira', {
    title: 'Ver los cortes de la tira vertical',
    description: 'En una tira vertical (webtoon): los tramos (páginas) con su posición en la tira, los cortes actuales entre ellos y qué viñetas o textos parte cada uno, y lo que haría cortar_tira en modo «ajustar» (mover solo los cortes que parten algo) y «automatico» (cortar de nuevo por los huecos en tramos de un alto máximo). Las posiciones van en píxeles de la tira desde arriba (al ancho del primer tramo).',
    inputSchema: { comic, alto_maximo: z.number().int().min(400).max(16000).optional().describe('Alto máximo de un tramo en píxeles (por defecto, 4 veces el ancho, hasta 8000)') },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c, alto_maximo }: { comic: string; alto_maximo?: number }) => {
    const ws = getComic(c);
    scrolled(ws);
    const m = ws.manifest, L = stripLayout(m.pages), spans = stripSpans(m);
    const maxHeight = alto_maximo ?? defaultMaxHeight(m);
    const cuts = stripCuts(m).map((cut, i) => {
      const parte = cutCrosses(spans, cut.y) ? crossedBy(ws, cut.y) : [];
      return { y: Math.round(cut.y), entre_paginas: [i + 1, i + 2], ...(cut.locked ? { inicio_de_capitulo: true } : {}), ...(parte.length ? { parte } : {}) };
    });
    return ok({
      ancho: m.pages[0]?.width, alto_total: Math.round(L.total), sin_vinetas: !m.pages.some((p) => p.panels?.length),
      tramos: m.pages.map((p, i) => ({ pagina: i + 1, desde: Math.round(L.starts[i]), alto: Math.round(L.heights[i]), vinetas: p.panels?.length ?? 0, textos: p.texts?.length ?? 0 })),
      cortes: cuts, cortes_que_parten: cuts.filter((x) => x.parte).length,
      alto_maximo: maxHeight,
      ajustar: planSummary(ws, fitCuts(m, stripCuts(m), { maxHeight })),
      automatico: planSummary(ws, autoCuts(m, { maxHeight })),
    });
  }));

  server.registerTool('cortar_tira', {
    title: 'Volver a cortar la tira vertical',
    description: 'En una tira vertical (webtoon), cambia los cortes entre tramos sin partir viñetas ni textos (spec §6.5): «ajustar» mueve solo los cortes que parten algo al hueco más cercano y corta los tramos más altos que el máximo; «automatico» corta la tira de nuevo por los huecos, en tramos de alto_maximo como mucho; «cortes» usa los que se den (píxeles de la tira desde arriba, los de ver_tira). Los inicios de capítulo no se mueven. Solo se rehacen las imágenes de los tramos que cambian; viñetas, textos y traducciones conservan sus ids, y las páginas se renumeran. Los mapas de profundidad de los tramos que cambian se quitan. Hazlo con las viñetas y los textos revisados. Con simular, solo dice qué haría.',
    inputSchema: {
      comic,
      modo: z.enum(['ajustar', 'automatico', 'cortes']).describe('Cómo elegir los cortes'),
      alto_maximo: z.number().int().min(400).max(16000).optional().describe('Alto máximo de un tramo en píxeles (ajustar y automatico; por defecto, 4 veces el ancho, hasta 8000)'),
      cortes: z.array(z.number()).optional().describe('Con modo «cortes»: alturas de los cortes en píxeles de la tira'),
      formato: z.enum(['igual', 'png']).optional().describe('Imágenes de los tramos nuevos: «igual», en el formato y con la calidad de los originales (por defecto; lo recomendable: casi el mismo tamaño), o «png», sin pérdida pero, con originales JPEG, varias veces más pesado (4 veces en una prueba): solo si lo pide el usuario'),
      simular: z.boolean().optional().describe('Solo decir qué haría, sin cambiar nada'),
    },
  }, tool(async ({ comic: c, modo, alto_maximo, cortes, formato, simular }: { comic: string; modo: 'ajustar' | 'automatico' | 'cortes'; alto_maximo?: number; cortes?: number[]; formato?: 'igual' | 'png'; simular?: boolean }) => {
    const ws = getComic(c);
    scrolled(ws);
    const m = ws.manifest;
    if (!m.pages.some((p) => p.panels?.length)) throw new Error('La tira no tiene viñetas: detéctalas (detectar_vinetas) y revísalas antes, para no cortar por medio de una.');
    const maxHeight = alto_maximo ?? defaultMaxHeight(m);
    let cuts: StripCut[];
    if (modo === 'cortes') {
      if (!cortes?.length) throw new Error('Con modo «cortes», da las alturas en cortes.');
      const total = stripLayout(m.pages).total;
      const bad = cortes.filter((y) => !(y > 0 && y < total));
      if (bad.length) throw new Error(`Cortes fuera de la tira (0–${Math.round(total)}): ${bad.join(', ')}.`);
      cuts = cortes.map((y) => ({ y }));
    } else cuts = modo === 'ajustar' ? fitCuts(m, stripCuts(m), { maxHeight }) : autoCuts(m, { maxHeight });
    if (simular) return ok({ simulado: true, ...planSummary(ws, cuts), parten: cuts.flatMap((x) => { const p = crossedBy(ws, x.y); return p.length ? [{ y: Math.round(x.y), parte: p }] : []; }) });
    const r = await recutStrip(ws, cuts, { format: formato === 'png' ? 'png' : 'same' });
    if (r.unchanged) return ok({ sin_cambios: true, tramos: r.before });
    return ok({
      tramos_antes: r.before, tramos: r.after, nuevos: r.made, conservados: r.kept,
      mb_nuevos: Math.round(r.madeBytes / 1e5) / 10, mb_sustituidos: Math.round(r.replacedBytes / 1e5) / 10,
      desbordan: r.crossing, ...(r.unlinked.length ? { textos_sin_vineta: r.unlinked } : {}),
      paginas: m.pages.map((p, i) => ({ pagina: i + 1, id: p.id, alto: p.height, vinetas: p.panels?.length ?? 0, textos: p.texts?.length ?? 0 })),
      nota: 'Las páginas se han renumerado: vuelve a mirarlas con ver_pagina.',
    });
  }));

  server.registerTool('calcular_profundidad', {
    title: 'Calcular la profundidad (paralaje)',
    description: 'Calcula en este equipo (Depth Anything V2 Small, en la GPU si la hay y si no en la CPU; 27–50 MB que se descargan la primera vez) los mapas de profundidad para el efecto de paralaje al leer (extensión depth). Viñeta a viñeta y sin contar los textos: hazlo con las viñetas y los textos ya revisados. Por defecto, solo las páginas sin mapa o con el mapa desactualizado. Unos segundos por página. Con quitar, borra los mapas.',
    inputSchema: {
      comic, paginas: pages,
      recalcular: z.boolean().optional().describe('Recalcular también los mapas al día'),
      quitar: z.boolean().optional().describe('Quitar los mapas en lugar de calcularlos'),
    },
  }, tool(async ({ comic: c, paginas, recalcular, quitar }: { comic: string; paginas?: number[]; recalcular?: boolean; quitar?: boolean }) => {
    const ws = getComic(c);
    const list = pagesArg(ws, paginas);
    if (quitar) {
      for (const i of list) clearDepth(ws, i);
      return ok({ quitados: list.length, con_mapa: ws.manifest.pages.filter((p) => p.depth).length });
    }
    if (!depthEngineP) {
      const { depthEngine } = await import('./depth-node.ts');
      depthEngineP = depthEngine({ onFallback: (m) => depthNotes.push(m) });
      depthEngineP.catch(() => { depthEngineP = undefined; });
    }
    const engine = await depthEngineP;
    const t0 = Date.now();
    const done = await computeDepth(ws, engine, { pages: list, force: recalcular });
    return ok({
      calculadas: done.map((d) => ({ pagina: d.page + 1, mapa: `${d.width}×${d.height}`, ms: d.ms })),
      ya_al_dia: list.length - done.length,
      sin_vinetas: list.filter((i) => !ws.manifest.pages[i].panels?.length).map((i) => i + 1),
      segundos: Math.round((Date.now() - t0) / 100) / 10,
      dispositivo: engine.backend === 'cpu' ? 'CPU (int8)' : `GPU (${engine.backend === 'gpu-f16' ? 'fp16' : 'fp32'})`,
      ...(depthNotes.length ? { avisos: depthNotes.splice(0) } : {}),
    });
  }));

  server.registerTool('ver_profundidad', {
    title: 'Ver el mapa de profundidad',
    description: 'La página y su mapa de profundidad, uno junto al otro (blanco = cerca, negro = lejos; las calles y lo que no es viñeta, negro). Sirve para comprobar que las figuras salen delante del fondo.',
    inputSchema: {
      comic, pagina: z.number().int().describe('Página (desde 1)'),
      tamano: z.number().int().min(300).max(2400).optional().describe('Alto de la imagen en píxeles (por defecto 900)'),
    },
    annotations: { readOnlyHint: true },
  }, tool(async ({ comic: c, pagina, tamano }: { comic: string; pagina: number; tamano?: number }) => {
    const ws = getComic(c);
    const i = pageIndex(ws, pagina);
    const png = depthOf(ws, i);
    if (!png) throw new Error(`La página ${pagina} no tiene mapa de profundidad: calcúlalo con calcular_profundidad.`);
    const map = await nodeDecoder(png, 'depth.png');
    if (!map) throw new Error('El mapa de profundidad no se puede leer.');
    const page = await pagePixels(ws, i);
    const h = Math.min(tamano ?? 900, page.height);
    const scaled = (px: Pixels) => resizeArea(px, Math.max(1, Math.round((px.width * h) / px.height)), h);
    const a = scaled(page), b = scaled(map), gap = 8;
    const W = a.width + gap + b.width;
    const data = new Uint8Array(W * h * 4).fill(255);
    for (let y = 0; y < h; y++) {
      data.set(a.data.subarray(y * a.width * 4, (y + 1) * a.width * 4), y * W * 4);
      data.set(b.data.subarray(y * b.width * 4, (y + 1) * b.width * 4), (y * W + a.width + gap) * 4);
    }
    const bytes = jpeg.encode({ data, width: W, height: h }, 82).data;
    return { content: [{ type: 'image' as const, data: Buffer.from(bytes).toString('base64'), mimeType: 'image/jpeg' }, ok({ pagina, estado: DEPTH_LABEL[depthState(ws, i)] }).content[0]] };
  }));

  server.registerTool('cerrar', {
    title: 'Cerrar el cómic',
    description: 'Cierra un cómic abierto (lo no guardado se pierde).',
    inputSchema: { comic },
  }, tool(async ({ comic: c }: { comic: string }) => {
    const ws = getComic(c);
    await ws.close();
    comics.delete(c);
    return ok({ cerrado: c });
  }));

  server.registerPrompt('preparar_comic', {
    title: 'Preparar un cómic',
    description: 'Prepara un cómic de principio a fin: viñetas, textos, OCR, revisión y, si se pide, traducción.',
    argsSchema: {
      ruta: z.string().describe('Ruta del cómic'),
      traducir_a: z.string().optional().describe('Idioma al que traducir (opcional)'),
      paralaje: z.string().optional().describe('«sí» para calcular también la profundidad para el paralaje'),
    },
  }, ({ ruta, traducir_a, paralaje }: { ruta: string; traducir_a?: string; paralaje?: string }) => ({
    messages: [{ role: 'user' as const, content: { type: 'text' as const, text:
      `Prepara el cómic ${ruta} con las herramientas de koma: ábrelo; detecta las viñetas y revísalas página a página con ver_pagina, corrigiendo con fijar_vinetas; detecta los bocadillos y cartelas y revísalos igual (corrige con fijar_textos los que falten, sobren o no encajen, y separa los bocadillos pegados: uno por región); lee el texto con OCR y revisa la transcripción texto a texto, de cerca con la zona de ver_pagina, para que diga lo que pone en la imagen letra a letra y signo a signo; si es una tira vertical (webtoon), mira los cortes entre tramos con ver_tira y, si parten viñetas o textos, corrígelos con cortar_tira; ${traducir_a ? `tradúcelo a ${traducir_a} con anadir_traduccion y escribir_textos, como un traductor de cómic; ` : ''}${paralaje && !/^no?$/i.test(paralaje.trim()) ? 'con las viñetas y los textos ya revisados, calcula la profundidad para el paralaje y comprueba algunas páginas con ver_profundidad; ' : ''}valida y guárdalo. Ve contándome qué corriges.` } }],
  }));

  // Se cierra todo al terminar.
  const closeAll = async () => { for (const e of engines.values()) await e.close().catch(() => {}); for (const e of detEngines.values()) await e.close().catch(() => {}); if (depthEngineP) await (await depthEngineP.catch(() => undefined))?.close().catch(() => {}); for (const ws of comics.values()) await ws.close().catch(() => {}); };
  process.on('SIGINT', () => { closeAll().finally(() => process.exit(0)); });
  await server.connect(new StdioServerTransport());
}

