// Fuentes de acceso aleatorio: el lector de ZIP solo pide los trozos que necesita
// (el índice central y cada página cuando se muestra), sin cargar el archivo entero.

export interface RandomAccessSource {
  /** Tamaño total en bytes. */
  readonly size: number;
  /** Lee `length` bytes a partir de `offset`. */
  read(offset: number, length: number): Promise<Uint8Array>;
  /** Libera recursos (ficheros abiertos...), si los hay. */
  close?(): Promise<void>;
}

/** Bytes ya cargados en memoria. */
export function bytesSource(bytes: Uint8Array): RandomAccessSource {
  return { size: bytes.length, read: async (o, l) => bytes.subarray(o, o + l) };
}

/** `Blob` o `File` del navegador (también existe en Node). Solo lee los trozos que se piden. */
export function blobSource(blob: Blob): RandomAccessSource {
  return { size: blob.size, read: async (o, l) => new Uint8Array(await blob.slice(o, o + l).arrayBuffer()) };
}

export interface HttpSourceOptions {
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

/**
 * Archivo remoto leído por partes con peticiones HTTP `Range`. El servidor debe admitirlas
 * (respuesta 206); si no, no es posible leerlo en streaming.
 */
export async function httpSource(url: string, opts: HttpSourceOptions = {}): Promise<RandomAccessSource> {
  const f = opts.fetch ?? fetch;
  const ranged = async (start: number, end: number) => {
    const res = await f(url, { headers: { ...opts.headers, Range: `bytes=${start}-${end}` } });
    if (res.status !== 206) {
      throw new Error(`${url}: el servidor no admite peticiones parciales (HTTP ${res.status} en lugar de 206)`);
    }
    return res;
  };
  const first = await ranged(0, 0);
  const total = Number(first.headers.get('content-range')?.split('/')[1]);
  await first.arrayBuffer();
  if (!Number.isFinite(total)) throw new Error(`${url}: el servidor no indica el tamaño total (Content-Range)`);
  return {
    size: total,
    read: async (o, l) => (l <= 0 ? new Uint8Array() : new Uint8Array(await (await ranged(o, o + l - 1)).arrayBuffer())),
  };
}
