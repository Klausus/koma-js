// Lector de ZIP: formatos, integridad, límites y lectura bajo demanda.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { bytesSource, crc32, ZipError, ZipReader, type RandomAccessSource } from '../src/index.ts';

/** Fuente que cuenta los bytes leídos. */
function counting(bytes: Uint8Array) {
  const s = bytesSource(bytes);
  const stats = { reads: 0, bytes: 0 };
  const src: RandomAccessSource = { size: s.size, read: async (o, l) => { stats.reads++; stats.bytes += l; return s.read(o, l); } };
  return { src, stats };
}

/** ZIP64 mínimo escrito a mano: una entrada "stored" con todos los campos de tamaño y posición en ZIP64. */
function zip64(name: string, data: Uint8Array): Uint8Array {
  const enc = new TextEncoder();
  const n = enc.encode(name);
  const parts: number[] = [];
  const u16 = (v: number) => parts.push(v & 0xff, (v >> 8) & 0xff);
  const u32 = (v: number) => { u16(v & 0xffff); u16(v >>> 16); };
  const u64 = (v: number) => { u32(v % 2 ** 32); u32(Math.floor(v / 2 ** 32)); };
  const crc = crc32(data);
  // cabecera local
  u32(0x04034b50); u16(45); u16(0x800); u16(0); u16(0); u16(0); u32(crc); u32(0xffffffff); u32(0xffffffff); u16(n.length); u16(20);
  parts.push(...n); u16(1); u16(16); u64(data.length); u64(data.length);
  parts.push(...data);
  const cdOffset = parts.length;
  // índice central
  u32(0x02014b50); u16(45); u16(45); u16(0x800); u16(0); u16(0); u16(0); u32(crc); u32(0xffffffff); u32(0xffffffff);
  u16(n.length); u16(28); u16(0); u16(0); u16(0); u32(0); u32(0xffffffff);
  parts.push(...n); u16(1); u16(24); u64(data.length); u64(data.length); u64(0);
  const cdSize = parts.length - cdOffset;
  const eocd64 = parts.length;
  u32(0x06064b50); u64(44); u16(45); u16(45); u32(0); u32(0); u64(1); u64(1); u64(cdSize); u64(cdOffset);
  u32(0x07064b50); u32(0); u64(eocd64); u32(1);
  u32(0x06054b50); u16(0); u16(0); u16(0xffff); u16(0xffff); u32(0xffffffff); u32(0xffffffff); u16(0);
  return new Uint8Array(parts);
}

test('lee entradas "stored" y "deflate", con nombres UTF-8, y respeta el orden', async () => {
  const bytes = zipSync({
    'koma.json': [strToU8('{"a":1}'), { level: 6 }],
    'páginas/001.jpg': [new Uint8Array([1, 2, 3]), { level: 0 }],
    'carpeta/': new Uint8Array(),
  });
  const z = await ZipReader.open(bytesSource(bytes));
  assert.deepEqual(z.names(), ['koma.json', 'páginas/001.jpg']); // las carpetas no son ficheros
  assert.equal(new TextDecoder().decode(await z.read('koma.json')), '{"a":1}');
  assert.deepEqual([...await z.read('páginas/001.jpg')], [1, 2, 3]);
});

test('lee un ZIP64', async () => {
  const z = await ZipReader.open(bytesSource(zip64('001.jpg', new Uint8Array([9, 8, 7, 6]))));
  assert.deepEqual(z.names(), ['001.jpg']);
  assert.deepEqual([...await z.read('001.jpg')], [9, 8, 7, 6]);
});

test('admite un comentario al final del archivo', async () => {
  const base = zipSync({ 'a.txt': [strToU8('hola'), { level: 0 }] });
  const comment = strToU8('comentario del archivo');
  const withComment = new Uint8Array(base.length + comment.length);
  withComment.set(base);
  withComment.set(comment, base.length);
  const eocd = withComment.length - comment.length - 22;
  withComment[eocd + 20] = comment.length & 0xff;
  withComment[eocd + 21] = comment.length >> 8;
  const z = await ZipReader.open(bytesSource(withComment));
  assert.equal(new TextDecoder().decode(await z.read('a.txt')), 'hola');
});

test('detecta datos dañados (CRC32) y lo que no es un ZIP', async () => {
  const bytes = zipSync({ 'a.txt': [strToU8('contenido original'), { level: 0 }] });
  const i = Buffer.from(bytes).indexOf('contenido');
  bytes[i] ^= 0xff;
  const z = await ZipReader.open(bytesSource(bytes));
  await assert.rejects(z.read('a.txt'), /CRC32/);
  await assert.rejects(ZipReader.open(bytesSource(strToU8('esto no es un zip, solo texto de relleno'))), ZipError);
});

test('aplica los límites de seguridad', async () => {
  const many = zipSync(Object.fromEntries(Array.from({ length: 30 }, (_, k) => [`${k}.txt`, strToU8('x')])));
  await assert.rejects(ZipReader.open(bytesSource(many), { maxEntries: 10 }), /entradas/);
  const bomb = zipSync({ 'bomba.bin': [new Uint8Array(4 * 1024 ** 2), { level: 9 }] });
  const z = await ZipReader.open(bytesSource(bomb));
  await assert.rejects(z.read('bomba.bin'), /zip bomb/);
});

test('lee bajo demanda: abrir y leer una página no lee el archivo entero', async () => {
  const big = (seed: number) => Uint8Array.from({ length: 1024 * 1024 }, (_, k) => (k * seed) & 0xff);
  const bytes = zipSync(Object.fromEntries(Array.from({ length: 5 }, (_, k) => [`${String(k).padStart(3, '0')}.jpg`, [big(k + 3), { level: 0 }]])));
  const { src, stats } = counting(bytes);
  const z = await ZipReader.open(src);
  const page = await z.read('002.jpg');
  assert.equal(page.length, 1024 * 1024);
  assert.ok(stats.bytes < bytes.length * 0.3, `leídos ${stats.bytes} de ${bytes.length} bytes`);
});
