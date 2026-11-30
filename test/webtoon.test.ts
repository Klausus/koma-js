// Importador de webtoon: decodificación PNG, detección de viñetas a lo largo de la tira,
// desbordamiento entre tramos y comparación con viñetas anotadas a mano en un caso real.
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { zlibSync } from 'fflate';
import { openCbz, validatePackage } from 'koma-validate';
import { crc32, decodePng, type Pixels } from '../src/index.ts';
import { importWebtoonPath, writeCbzFile } from '../src/node.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'koma-webtoon-'));
const EXAMPLE = new URL('../vendor/koma/examples/peppercarrot-ep01-webtoon/', import.meta.url).pathname;

/** Codifica un PNG de 8 bits usando, fila a fila, los cinco filtros (0–4) para probar el decodificador. */
function encodePng(px: Pixels, color: 0 | 2 | 3 | 6 = 6): Uint8Array {
  const ch = { 0: 1, 2: 3, 3: 1, 6: 4 }[color];
  const stride = px.width * ch;
  const palette: number[][] = [];
  const src = new Uint8Array(px.height * stride);
  for (let i = 0; i < px.width * px.height; i++) {
    const [r, g, b, a] = px.data.subarray(i * 4, i * 4 + 4);
    if (color === 0) src[i] = r;
    else if (color === 2) src.set([r, g, b], i * 3);
    else if (color === 6) src.set([r, g, b, a], i * 4);
    else {
      let k = palette.findIndex((c) => c[0] === r && c[1] === g && c[2] === b);
      if (k < 0) { k = palette.length; palette.push([r, g, b]); }
      src[i] = k;
    }
  }
  const raw = new Uint8Array(px.height * (stride + 1));
  for (let y = 0; y < px.height; y++) {
    const f = y % 5;
    raw[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const x = src[y * stride + i];
      const a = i >= ch ? src[y * stride + i - ch] : 0;
      const b = y > 0 ? src[(y - 1) * stride + i] : 0;
      const c = i >= ch && y > 0 ? src[(y - 1) * stride + i - ch] : 0;
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      raw[y * (stride + 1) + 1 + i] = (x - pred) & 0xff;
    }
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, px.width);
  new DataView(ihdr.buffer).setUint32(4, px.height);
  ihdr.set([8, color, 0, 0, 0], 8);
  const parts = [new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
  if (color === 3) parts.push(chunk('PLTE', new Uint8Array(palette.flat())));
  parts.push(chunk('IDAT', zlibSync(raw)), chunk('IEND', new Uint8Array()));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

/** Tramo blanco con rectángulos oscuros (viñetas) en las filas indicadas. */
function slice(width: number, height: number, boxes: [number, number, number, number][]): Pixels {
  const data = new Uint8Array(width * height * 4).fill(255);
  for (const [x0, y0, x1, y1] of boxes) {
    for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
      for (let x = x0; x < x1; x++) {
        const o = (y * width + x) * 4;
        data[o] = 40 + ((x * 7 + y * 3) % 90); data[o + 1] = 60; data[o + 2] = 90 + (y % 50);
      }
    }
  }
  return { width, height, data };
}

function validate(path: string) {
  const r = validatePackage(openCbz(path));
  return r.issues.map((i) => `${i.level}:${i.rule} ${i.path} ${i.message}`);
}

test('decodificador PNG: cinco filtros de fila y cuatro tipos de color', () => {
  const img: Pixels = { width: 23, height: 17, data: new Uint8Array(23 * 17 * 4) };
  for (let i = 0; i < 23 * 17; i++) img.data.set([(i * 37) & 0xff, (i * 11) & 0xff, (i * 5) & 0xff, 255 - (i & 0x7f)], i * 4);
  const decoded = decodePng(encodePng(img, 6))!;
  assert.deepEqual([decoded.width, decoded.height], [23, 17]);
  assert.deepEqual(decoded.data, img.data, 'RGBA');
  const rgb = decodePng(encodePng(img, 2))!;
  for (let i = 0; i < 23 * 17; i++) assert.deepEqual([...rgb.data.subarray(i * 4, i * 4 + 4)], [...img.data.subarray(i * 4, i * 4 + 3), 255]);
  const gray: Pixels = { width: 9, height: 7, data: new Uint8Array(9 * 7 * 4).map((_, i) => (i % 4 === 3 ? 255 : Math.floor(i / 4) * 3)) };
  assert.deepEqual(decodePng(encodePng(gray, 0))!.data, gray.data, 'gris');
  const pal: Pixels = { width: 8, height: 8, data: new Uint8Array(8 * 8 * 4).map((_, i) => (i % 4 === 3 ? 255 : (Math.floor(i / 32) % 3) * 100)) };
  assert.deepEqual(decodePng(encodePng(pal, 3))!.data, pal.data, 'paleta');
});

test('caso real: los tramos de Pepper&Carrot sin koma.json → las mismas viñetas que anotadas a mano', async () => {
  const dir = join(tmp(), 'tira');
  mkdirSync(dir);
  for (const f of readdirSync(EXAMPLE).filter((f) => f.endsWith('.jpg'))) cpSync(join(EXAMPLE, f), join(dir, f));
  const imp = await importWebtoonPath(dir, { unit: { type: 'episode', number: '1' } });
  const out = `${dir}.cbz`;
  await writeCbzFile(out, imp.manifest, imp.files);
  await imp.close();
  assert.deepEqual(validate(out), []);

  const ref = JSON.parse(readFileSync(join(EXAMPLE, 'koma.json'), 'utf8'));
  assert.equal(imp.manifest.metadata?.layout, 'scrolled');
  ref.pages.forEach((p: any, i: number) => {
    const got = imp.manifest.pages[i].panels ?? [];
    assert.equal(got.length, (p.panels ?? []).length, `${p.id}: número de viñetas`);
    (p.panels ?? []).forEach((v: any, k: number) => {
      for (const c of ['x', 'y', 'w', 'h']) {
        const d = Math.abs((got[k].shape as any)[c] - v.shape[c]);
        assert.ok(d < 0.006, `${p.id} viñeta ${k + 1}, ${c}: ${(got[k].shape as any)[c]} frente a ${v.shape[c]} anotado`);
      }
    });
  });
  const crossing = imp.manifest.pages[6].panels![0].shape as { y: number; h: number };
  assert.ok(crossing.y + crossing.h > 1, 'la viñeta de la página 3 desborda al tramo siguiente');
});

test('tira sintética: la viñeta que cruza tramos desborda; con anchos distintos se parte y avisa', async () => {
  // Tres tramos de 400 px: viñeta A dentro del 1; viñeta B del final del 1 al principio del 3.
  const mk = (widths: number[]) => {
    const dir = join(tmp(), 'tira');
    mkdirSync(dir);
    const s = (w: number, boxes: [number, number, number, number][]) => slice(w, 600, boxes.map(([x0, y0, x1, y1]) => [Math.round(x0 * w / 400), y0, Math.round(x1 * w / 400), y1]));
    writeFileSync(join(dir, '01.png'), encodePng(s(widths[0], [[20, 30, 380, 250], [20, 400, 380, 600]])));
    writeFileSync(join(dir, '02.png'), encodePng(s(widths[1], [[20, 0, 380, 600]])));
    writeFileSync(join(dir, '03.png'), encodePng(s(widths[2], [[20, 0, 380, 150], [20, 300, 380, 560]])));
    return dir;
  };
  const same = mk([400, 400, 400]);
  const a = await importWebtoonPath(same);
  await writeCbzFile(`${same}.cbz`, a.manifest, a.files);
  await a.close();
  assert.deepEqual(a.manifest.pages.map((p) => p.panels?.length ?? 0), [2, 0, 1]);
  const b = a.manifest.pages[0].panels![1].shape as { y: number; h: number };
  assert.ok(Math.abs(b.y + b.h - (1 + 1 + 150 / 600)) < 0.01, `B acaba en el tramo 3: ${b.y + b.h}`);
  assert.deepEqual(validate(`${same}.cbz`), []);

  const diff = mk([400, 500, 400]);
  const c = await importWebtoonPath(diff);
  await writeCbzFile(`${diff}.cbz`, c.manifest, c.files);
  await c.close();
  assert.deepEqual(c.manifest.pages.map((p) => p.panels?.length ?? 0), [2, 1, 2], 'B partida en un trozo por tramo');
  assert.match(c.warnings.join(' '), /se han partido en trozos/);
  assert.deepEqual(validate(`${diff}.cbz`).filter((i) => i.startsWith('error')), []);
});

test('sin detección de viñetas (panels: false): solo los tramos', async () => {
  const dir = join(tmp(), 'tira');
  mkdirSync(dir);
  writeFileSync(join(dir, '1.png'), encodePng(slice(100, 300, [[10, 10, 90, 290]])));
  const imp = await importWebtoonPath(dir, { panels: false });
  await imp.close();
  assert.equal(imp.manifest.metadata?.layout, 'scrolled');
  assert.equal(imp.manifest.pages[0].panels, undefined);
});

// --- Regresiones encontradas al probar en local con webtoons comerciales reales (no incluidos) ---
// Cada caso reproduce con imágenes sintéticas un fallo real, sin usar nada de esas obras.

/** Lienzo RGBA con utilidades de dibujo. */
function canvas(width: number, height: number, bg: [number, number, number]) {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) data.set([...bg, 255], i * 4);
  const set = (x: number, y: number, c: [number, number, number]) => {
    if (x >= 0 && y >= 0 && x < width && y < height) data.set([...c, 255], (y * width + x) * 4);
  };
  return {
    px: { width, height, data } as Pixels,
    rect(x0: number, y0: number, x1: number, y1: number, c: [number, number, number]) {
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) set(x, y, c);
    },
    /** Contorno fino de elipse (bocadillo blanco sobre fondo blanco). */
    ring(cx: number, cy: number, rx: number, ry: number) {
      for (let a = 0; a < 2 * Math.PI; a += 0.002) for (let d = 0; d < 2; d++) {
        set(Math.round(cx + (rx - d) * Math.cos(a)), Math.round(cy + (ry - d) * Math.sin(a)), [0, 0, 0]);
      }
    },
    /** Una línea de "texto": manchas oscuras. */
    text(x0: number, y0: number, x1: number, h: number) {
      for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x1; x++) if ((x * 13 + y * 7) % 5 < 2) set(x, y, [20, 20, 20]);
    },
  };
}

async function detectIn(name: string, ...slices: Pixels[]) {
  const dir = join(tmp(), name);
  mkdirSync(dir);
  slices.forEach((s, k) => writeFileSync(join(dir, `${k + 1}.png`), encodePng(s)));
  const imp = await importWebtoonPath(dir);
  await imp.close();
  return imp.manifest.pages.flatMap((p) => p.panels ?? []).map((v) => v.shape as { x: number; y: number; w: number; h: number });
}

test('regresión: un bocadillo blanco sobre fondo blanco no se parte en trozos', async () => {
  const c = canvas(720, 1400, [255, 255, 255]);
  c.ring(360, 300, 220, 140); // bocadillo suelto en el hueco
  c.text(250, 290, 470, 18);
  c.ring(250, 760, 160, 90); // bocadillo que sobresale por encima de una viñeta
  c.text(170, 740, 330, 16);
  c.rect(40, 800, 680, 1300, [90, 60, 140]);
  const panels = await detectIn('bocadillos', c.px);
  assert.equal(panels.length, 2, JSON.stringify(panels));
  assert.ok(panels[1].y * 1400 < 680, 'la viñeta incluye el bocadillo que sobresale');
});

test('regresión: las líneas de una misma cartela forman un solo bloque', async () => {
  const c = canvas(720, 900, [255, 255, 255]);
  c.rect(40, 40, 680, 400, [70, 120, 160]);
  c.text(200, 520, 520, 22); // línea 1
  c.text(160, 560, 560, 22); // línea 2, separada 18 px (2,5 % del ancho)
  const panels = await detectIn('cartela', c.px);
  assert.equal(panels.length, 2, JSON.stringify(panels));
});

test('regresión: una viñeta con fondo liso a todo el ancho no se parte', async () => {
  const c = canvas(720, 900, [255, 255, 255]);
  c.rect(0, 200, 720, 600, [20, 50, 110]); // franja azul lisa, a sangre
  c.text(120, 260, 600, 20);
  c.rect(330, 430, 390, 490, [200, 200, 220]); // icono
  const panels = await detectIn('franja', c.px);
  assert.equal(panels.length, 1, JSON.stringify(panels));
  assert.ok(Math.abs(panels[0].y * 900 - 200) < 3 && Math.abs(panels[0].h * 900 - 400) < 3, JSON.stringify(panels[0]));
});

// No es una regresión (también pasaba antes): protege la regla del color de fondo.
test('protección: tira con fondo de color (no blanco ni negro) separa sus viñetas', async () => {
  const pastel: [number, number, number] = [250, 214, 165];
  const c = canvas(720, 1300, pastel);
  c.rect(40, 60, 680, 500, [60, 90, 70]);
  c.rect(40, 700, 680, 1200, [120, 40, 60]);
  assert.equal((await detectIn('pastel', c.px)).length, 2);
});

test('regresión: capítulos en subcarpetas → índice con números normalizados', async () => {
  const dir = join(tmp(), 'Arco 1');
  for (const cap of ['Capítulo 01', 'Capítulo 02', 'Capítulo 10']) {
    mkdirSync(join(dir, cap), { recursive: true });
    for (const n of ['01', '02']) writeFileSync(join(dir, cap, `${n}.png`), encodePng(slice(100, 200, [[10, 10, 90, 190]])));
  }
  const imp = await importWebtoonPath(dir, { panels: false });
  await imp.close();
  assert.deepEqual(imp.manifest.contents?.map((c) => [c.id, c.number, c.start, c.end]), [
    ['ch-1', '1', 'p1', 'p2'], ['ch-2', '2', 'p3', 'p4'], ['ch-10', '10', 'p5', 'p6'],
  ]);
});
