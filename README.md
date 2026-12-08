# koma-js

Librería en TypeScript para **leer archivos [Koma](https://github.com/Klausus/koma)**: cómic, manga, manhwa, manhua y webtoon en CBZ, con viñetas, textos en varios idiomas y tira vertical. Funciona en el **navegador** y en **Node.js**.

Un archivo Koma es un `.cbz` normal con un `koma.json` dentro. `koma-js` abre los dos tipos:

- **con datos Koma:** da acceso a páginas, viñetas, regiones de texto, traducciones e índice;
- **sin ellos** (o si `koma.json` está roto o es de una versión mayor no soportada): lo abre como un CBZ normal, con las páginas en orden natural, y explica el motivo en `warnings`.

## Características

- **Lectura bajo demanda.** Solo lee el índice del ZIP y cada página cuando se pide. Admite bytes en memoria, `Blob`/`File` del navegador, ficheros en disco y **HTTP con `Range`**, sin descargar el archivo entero.
- **ZIP robusto:** ZIP64, `stored` y `deflate`, nombres UTF-8 o CP437, comprobación de CRC32 y límites contra *zip bombs* (spec §9).
- **Comportamiento normativo de la especificación**, comprobado con los **vectores oficiales**:
  - alias de idioma (`es-LA` → `es-419`);
  - selección de traducción con respaldo regional (`es-MX` → `es-419` → `es`);
  - rectángulos contenedores;
  - tira vertical con desbordamiento.
- **Lectura tolerante** (spec §6.6): ignora los campos desconocidos y aplica los ficheros externos junto al CBZ (spec §2.3).
- **Importador:** convierte una carpeta de imágenes, un CBZ o un CBR sin `koma.json` en un CBZ Koma, y escribe el CBZ en streaming.
- **Dependencias mínimas:** [fflate](https://github.com/101arrowz/fflate) para comprimir y descomprimir y, solo en la parte de Node, [jpeg-js](https://github.com/eugeneware/jpeg-js) para decodificar JPEG. Los codificadores PNG y JPEG son propios.

## Instalación

```sh
npm install koma-js
```

## Uso

### Navegador (un `File` de un `<input type="file">`)

```ts
import { openKoma, blobSource } from 'koma-js';

const book = await openKoma(blobSource(file));
const id = book.chooseTranslation(navigator.languages as string[]); // p. ej. "es-419-faro"
const translation = id ? await book.translation(id) : undefined;

for (const page of book.pages) {
  const { bytes, mediaType } = await book.pageImage(page.index);
  const url = URL.createObjectURL(new Blob([bytes], { type: mediaType }));
  // page.panels: viñetas en orden de lectura; page.texts: regiones de texto.
  // translation?.texts[region.id]: el texto de cada región en la traducción elegida.
}
```

### Por HTTP, sin descargar el archivo entero

```ts
import { openKoma, httpSource } from 'koma-js';

const book = await openKoma(await httpSource('https://ejemplo.org/tomo-3.cbz'));
```

El servidor tiene que admitir peticiones `Range` (respuesta 206).

### Node.js

```ts
import { openKomaFile } from 'koma-js/node';

const book = await openKomaFile('Mi tomo.cbz'); // también lee "Mi tomo.koma.json" y "Mi tomo.koma.*.json"
console.log(book.metadata, book.translations);
await book.close();
```

### Importar imágenes sin `koma.json`

```ts
import { importPath, writeCbzFile } from 'koma-js/node';

const imp = await importPath('Tomo 3/', { readingDirection: 'rtl', lang: 'ja' }); // carpeta, .cbz o .cbr
console.log(imp.warnings);
await writeCbzFile('Tomo 3.cbz', imp.manifest, imp.files);
await imp.close();
```

El importador:

- ordena las páginas por nombre en **orden natural** (`2` antes de `10`) y lee el tamaño de cada imagen desde su cabecera;
- marca como **doble página** las imágenes apaisadas;
- toma de `ComicInfo.xml` la dirección de lectura (`<Manga>YesAndRightToLeft</Manga>`), la serie, el tomo y el idioma, salvo que se indiquen;
- crea el **índice de capítulos** a partir de los marcadores (`<Page Bookmark="Capítulo 12">`) de `ComicInfo.xml`: reconoce "Capítulo 12", "Chapter 12.5", "Ch. 7", "Episodio 3" o "第13話", y usa ids estables (`ch-12`) para que el mismo capítulo tenga el mismo id en su CBZ suelto y en el tomo. También respeta `DoublePage="true"`;
- descarta la basura de sistema (`__MACOSX`, `.DS_Store`, `Thumbs.db`...);
- escribe `koma.json` como primera entrada y las imágenes **sin recomprimir**.

### ACBF

`koma import` reconoce un libro **ACBF** (un `.acbf` suelto, o un CBZ o carpeta que lo contenga) y lo convierte con todo su contenido:

- viñetas y zonas de texto, de píxeles a coordenadas normalizadas (rectángulos si son cuatro esquinas alineadas, polígonos si no);
- capas de texto por idioma: `show="False"` pasa a rotulado en la imagen y `show="True"` a texto pintado por el lector. Las zonas con el mismo polígono en varios idiomas se fusionan en una región;
- tipos de texto (`commentary` → `caption`, `sound` → `sfx`...), colores de fondo heredados, zonas transparentes (`style.background: "none"`), texto invertido y rotación;
- títulos de página como índice, serie y número, traductores como procedencia, y la etiqueta no estándar `<reading-direction>`;
- imágenes incrustadas en base64, que se extraen como ficheros.

Lo que Koma 0.1 todavía no recoge (marcado dentro del texto, notas, saltos, transiciones, hoja de estilo CSS) se avisa en lugar de perderse en silencio. Con el ejemplo oficial de ACBF, *Craphound* (24 páginas, 151 viñetas, 546 zonas de texto en dos idiomas), el resultado valida sin errores ni avisos. Se probó en local, porque su licencia no comercial impide incluirlo.

### Divina

`koma import` también reconoce una publicación **Divina** (Readium): una carpeta o un CBZ con `manifest.json`, un `.divina` o el propio `manifest.json`. Convierte:

- `readingOrder` en páginas, con el tamaño real de cada imagen, `side` y la portada;
- título, identificador, serie y número, traductor como procedencia, sentido de lectura y tira vertical (`layout: "scrolled"`);
- el índice (`toc`), aplanado a sus entradas finales porque Koma 0.1 no anida;
- los documentos **Guided Navigation**: viñetas (`panel`) y bocadillos (`speechBubble`, `sound`...) con `#xywh` en porcentaje o en píxeles, y su texto en cada idioma.

Si el orden natural de los nombres no es el de lectura, las páginas se renombran. Lo que Koma 0.1 no recoge (descripciones de accesibilidad, textos sin posición, audio, imágenes alternativas, transiciones) se avisa. Con el ejemplo de cómic accesible de Readium (*Pepper&Carrot*, 8 páginas, 29 viñetas) el resultado valida sin errores ni avisos.

### EPUB

`koma import tomo.epub` (también `.kepub.epub` y `.kepub`) convierte un cómic o manga en EPUB, sobre todo de diseño fijo, como los que generan KCC y muchas editoriales:

- **Páginas:** la imagen de cada página del spine (`<img>` o `<svg><image>`), sin recomprimir. Si el orden natural de los nombres no es el de lectura, se renumeran. Las imágenes repetidas, los XHTML, las hojas de estilo y las fuentes no van al CBZ.
- **Sentido de lectura:** `page-progression-direction="rtl"` o `primary-writing-mode` (KCC). Ya no hay que adivinarlo.
- **Posición en la doble página:** `page-spread-left`, `page-spread-right` y `page-spread-center` pasan a `side`.
- **Índice:** el de EPUB 3 (`nav`) o el NCX de EPUB 2, como capítulos.
- **Metadatos:** título, idioma, serie y número (`belongs-to-collection` de EPUB 3 o `calibre:series` de Calibre).
- **Portada:** si no estaba entre las páginas, se añade.
- **Lo que no se importa:** el "Panel View" de Kindle que añade KCC, que es una rejilla fija de cuartos o mitades de página, no viñetas. Tampoco el texto que haya fuera de las imágenes. Se avisa de los dos.
- **EPUB con DRM:** se rechazan con un mensaje claro.

### PanelReader

[PanelReader](https://github.com/Kaito0/panelreader.koplugin) es un plugin de KOReader que lee las viñetas de un JSON junto al cómic (`<nombre>.json`). Sus scripts lo generan con Kumiko, YOLO o Magi, y guarda rectángulos de 0 a 1 por página y el sentido de lectura.

Si un CBZ, CBR o carpeta tiene ese JSON al lado (o en `panel_result/`), `koma import` lo usa. También se puede pasar el propio JSON: `koma import "Tomo 1.json"`.

- Se leen todas las variantes que entiende el plugin: lista de páginas, diccionario por nombre o número, `panels` suelto e índice de capítulos con un JSON por capítulo. Los capítulos pasan al índice de Koma.
- Cada página del JSON se asocia por el nombre de su imagen y, si no lo trae, por número (en orden natural, como KOReader).
- El orden de las viñetas del JSON es el orden de lectura.

### Datos de catálogo

Koma guarda, todo opcional (spec §4.2):
- **Sinopsis:** de la obra, de la publicación y de cada capítulo, en varios idiomas.
- **Autoría con roles:** `story-and-art`, `story`, `art`, `colors`…, con el nombre en varias escrituras.
- **Categorías:** `manga`, `manhwa`, `european`, `webtoon`, `4koma`…
- **Géneros:** de un vocabulario común.
- **Etiquetas libres:** por idioma.

Los importadores los leen de donde existan: `ComicInfo.xml`, EPUB (`dc:creator` con rol, `dc:description`, `dc:subject`), ACBF, Divina y PDF. Los géneros escritos a mano se reconocen en español e inglés ("Ciencia ficción", "Sci-Fi"); lo demás queda como etiqueta. `koma info` los muestra.

### ComicInfo.xml

Cada CBZ que escribe `koma-js` lleva un `ComicInfo.xml` coherente con `koma.json`. Así los lectores que no conocen Koma (Mihon, Komga, Kavita, KOReader…) muestran bien la serie, el título y el número, la portada, las dobles páginas y los capítulos.

- **Qué se escribe:** solo lo que Koma sabe.
  - `Title`, `Series`, `Volume` o `Number`, `Summary`, autoría por roles (`Writer`, `Penciller`, `Inker`, `Colorist`, `Letterer`, `CoverArtist`, `Editor`), `Translator`, `Genre` (con la etiqueta en el idioma del libro), `Tags`, `PageCount`, `LanguageISO`, `Manga` (`YesAndRightToLeft`, o `Yes` para manga, manhwa o manhua que se lee de izquierda a derecha) y `GTIN` (si el identificador es un ISBN);
  - en `Pages`, la portada, las dobles páginas, un `Bookmark` en el inicio de cada capítulo y el tamaño de cada página.

  Lo que Koma no sabe no se inventa.
- **Si el cómic ya traía un `ComicInfo.xml`:** se conserva tal cual, incluidos campos propios como los `ty:` y `mh:` de Mihon. Solo se actualizan esos campos, en el orden del esquema.
- **Para no escribirlo:** `--no-comicinfo` (o `comicInfo: false` en `writeCbz`).

### Imágenes: formato, calidad y tamaño (opcional)

Por defecto, `koma import` copia las imágenes tal cual, sin recomprimir. Si se quiere un CBZ para un dispositivo concreto, se puede forzar el formato, la calidad y el tamaño. Se hace con un preset o a mano, y lo puesto a mano modifica el preset:

| Preset | Formato | Por páginas | Webtoon | Para |
|---|---|---|---|---|
| `tablet` | JPEG 90 | alto ≤ 2560 px | ancho ≤ 1440 px | tabletas |
| `movil` (alias `ereader`) | JPEG 80 | alto ≤ 2000 px | ancho ≤ 1080 px | móviles y lectores de tinta en color |
| `ereader-bn` | JPEG 80, escala de grises | alto ≤ 2000 px | ancho ≤ 1080 px | lectores de tinta en blanco y negro |
| `ligero` | WebP 75 (sin codificador WebP, JPEG 75) | alto ≤ 1600 px | ancho ≤ 800 px | ocupar lo mínimo |

```sh
koma import "Tomo 1.cbr" --preset movil
koma import "Tomo 1.cbr" --preset movil --quality 70
koma import "Tomo 1.cbr" --format webp --quality 85 --max-height 2400 --gray
```

- El tamaño es un **máximo**: nunca se amplía. Una doble página puede medir el doble de ancho. En una tira vertical se limita el ancho, con la misma escala en todos los tramos.
- Para reducir se **promedian áreas**, el método correcto: sin dientes de sierra ni líneas finas perdidas.
- Viñetas y regiones no cambian, porque sus coordenadas son proporcionales. Solo cambian el tamaño de cada página y, si cambia el formato, la extensión del fichero.
- Si el formato no cambia y no hay que reducir, se conserva el original cuando recomprimirlo no lo hace más pequeño. Recomprimir un JPEG muy comprimido a calidad 80 puede hacerlo crecer.
- JPEG y PNG se codifican sin programas externos. WebP necesita `cwebp` (paquete `webp`), ImageMagick o `ffmpeg` con libwebp.
- **Rendimiento:** con un tomo real de 358 páginas (1826×2730, 476 MB), `--preset movil` tarda unos 2 minutos y lo deja en 313 MB.

### PDF

Muchos cómics se distribuyen en PDF cuyas páginas son imágenes. `koma import tomo.pdf` las saca **sin recomprimir**:

- **JPEG:** se copian byte a byte como `.jpg`. El CBZ ocupa lo mismo que el PDF.
- **Imágenes sin pérdida** (Flate, en RGB, gris, paleta, máscaras de 1 bit...): se guardan como PNG. Si ya llevan el filtrado de filas de PNG, se reutilizan sus datos comprimidos tal cual.
- **Una imagen centrada en una hoja de otra proporción** (un cómic en una hoja A4): se extrae la imagen, sin los márgenes de relleno.

Las páginas que no son una sola imagen (varias imágenes, dibujo vectorial, texto encima, páginas giradas) se **renderizan** con un programa del sistema:
- macOS: PDFKit, incluido en el sistema;
- cualquier sistema: `pdftoppm` (Poppler), `mutool` (MuPDF) o Ghostscript.

Sin ninguno, se usa su imagen principal o se omiten, y se avisa. El JPEG 2000 se convierte a PNG como los WebP. También se importan el título, los marcadores del PDF (como índice de capítulos) y el sentido de lectura (`/Direction /R2L`). El lector de PDF es propio y lee:
- índices clásicos y en flujo (PDF 1.5);
- objetos comprimidos y actualizaciones incrementales;
- PDF con el índice roto, que se reconstruye.

Los PDF cifrados no se admiten.

### Mokuro

Un volumen procesado con [Mokuro](https://github.com/kha-white/mokuro) (OCR de manga) se importa con `koma import "Vol 03.mokuro"` o con la carpeta o el CBZ del volumen si tiene su `.mokuro` al lado. Cada caja de texto pasa a ser una región, y la transcripción va en la traducción rotulada en la imagen (`source.tool: "mokuro <versión>"`), lista para seleccionar, buscar o consultar el diccionario. También se importan serie, tomo e identificadores. Las regiones conservan el orden de Mokuro, cuyo detector ya las ordena para manga japonés, y usan `kind: "other"`, porque el OCR no distingue diálogo, cartela u onomatopeya. La lectura es de derecha a izquierda salvo que `ComicInfo.xml` diga otra cosa.

### Webtoon (tira vertical)

```ts
import { importWebtoonPath, writeCbzFile } from 'koma-js/node';

const imp = await importWebtoonPath('Episodio 27/', { unit: { type: 'episode', number: '27' } });
await writeCbzFile('Episodio 27.cbz', imp.manifest, imp.files);
await imp.close();
```

- **Los tramos se conservan intactos**, sin recodificar: un lector de CBZ clásico los ve igual que antes.
- **Las viñetas se detectan solas**, buscando los huecos de color uniforme entre ellas a lo largo de la tira entera. Las que cruzan de un tramo a otro se expresan con **desbordamiento** (spec §6.5.1).
- **Con tramos de anchos distintos** no se puede desbordar (S22): esas viñetas se parten en un trozo por tramo, con aviso.
- **Volver a cortar los tramos** entre viñetas se hace aparte (abajo): con `koma recut`, desde el servidor MCP (`cortar_tira`) o en el editor [koma-studio](https://github.com/Klausus/koma-studio), con la tira a la vista.

Detectar viñetas requiere decodificar las imágenes:
- en Node, PNG con un decodificador propio y JPEG con [jpeg-js](https://github.com/eugeneware/jpeg-js), en JavaScript puro;
- en Node, **WebP y GIF** se convierten a un PNG temporal con un programa del sistema, solo para analizarlos: el CBZ guarda siempre la imagen original, sin recomprimir. Se usa el primero que haya:
  - macOS: `sips`, incluido en el sistema;
  - Windows: PowerShell, incluido. Lee GIF siempre; WebP necesita la extensión de imágenes WebP de Windows;
  - cualquier sistema: `dwebp` (paquete `webp` en Linux), ImageMagick o `ffmpeg`.

  Si no hay ninguno, ese tramo cuenta como contenido sin huecos, se avisa y la detección sigue con los demás;
- en el navegador, `importWebtoon` recibe un `decode` que puede usar el decodificador del propio navegador (`createImageBitmap` + `OffscreenCanvas`).

Con el episodio 1 de Pepper&Carrot cortado en tramos, la detección coincide con las viñetas anotadas a mano con una diferencia máxima de 0,4 % (unos 4 px en 1.200).

También se ha probado **en local** con dos webtoons coreanos comerciales traducidos (más de 250 tramos en PNG y JPEG, con fondos blancos, negros y degradados), que no se incluyen en el repositorio. De ahí salieron varias mejoras: detección en streaming (memoria acotada), índice desde subcarpetas y una detección más robusta. Cada fallo encontrado tiene su prueba sintética.

Cómo decide:
- **Hueco:** una fila del color de fondo de la tira (blanco, negro o el color uniforme más frecuente del tramo) en la que prácticamente ningún píxel se sale de ese color. Así, el contorno fino de un bocadillo o el fondo liso de una viñeta cuentan como contenido.
- **Bocadillos que sobresalen** de una viñeta se incluyen en ella.
- **Las líneas de una misma cartela** se unen en un solo paso de lectura.

**Límite conocido:** dos viñetas **sin hueco entre ellas** (escenas a sangre que empiezan justo donde acaba la anterior, o montajes diagonales superpuestos) se detectan como un solo paso de lectura. Separarlas necesitaría otro tipo de análisis (bordes, cambios de escena). En el editor se parten de un clic.

#### Volver a cortar la tira

```ts
import { fitCuts, planRecut, stripCuts } from 'koma-js';

// Los cortes de ahora, llevados a los huecos entre viñetas; los tramos de más de 3.000 px, cortados.
const cuts = fitCuts(manifest, stripCuts(manifest), { maxHeight: 3000 });
const plan = planRecut(manifest, cuts);
// plan.tramos: qué filas de qué tramos originales van en cada tramo nuevo (o `keep` si no cambia).
// plan.pages: las páginas nuevas, con las viñetas y los textos reubicados.
```

- **Sin píxeles:** el plan dice qué trozo de cada tramo original va en cada tramo nuevo, y quien lo usa compone las imágenes. Los tramos que no cambian (`keep`) conservan su imagen tal cual.
- **Componer las imágenes:** `composeTramo(plan, j, source)` hace la de un tramo nuevo en JavaScript puro (y escala los trozos de tramos con otro ancho); el editor usa un canvas del navegador, más rápido. En Node, `recutStrip(ws, cuts)` (`koma-js/node`) lo hace todo sobre un cómic abierto: compone y codifica los tramos que cambian, en el formato de los originales (en JPEG, con sus mismas tablas de cuantización y su submuestreo: la misma calidad y casi el mismo tamaño) o en PNG (`format: 'png'`, con la compresión máxima), y quita los mapas de profundidad de esos tramos.
- **Los inicios de capítulo** son siempre cortes y no se mueven.
- **Un corte parte una viñeta** solo si pasa por dentro de ella (`cutCrosses`), no si pasa justo por su borde. `fitCuts` lleva cada corte que parte algo al hueco más cercano y deja los demás donde están; `autoCuts` corta la tira desde cero.
- **Viñetas y textos** conservan su `id`, su orden y sus traducciones, y se anclan en el tramo nuevo donde empiezan. Si un corte los parte, desbordan al tramo siguiente (spec §6.5.1). Un texto que pasa a empezar en otro tramo que su viñeta deja de apuntarla (S2).
- **Ids e imágenes:** si las páginas siguen el patrón `p1`, `p2`…, se renumeran, y las imágenes se nombran `001.png`, `002.png`… en la carpeta de su tramo, para que el orden natural de los nombres sea el de lectura (S12).
- **El índice** (`contents`) se actualiza.

```sh
npx koma recut "Episodio 27.cbz" --force                  # corta de nuevo por los huecos, tramos de 4 × ancho como mucho
npx koma recut "Episodio 27.cbz" --fit --force            # mueve solo los cortes que parten algo
npx koma recut "Episodio 27.cbz" --max-height 6000 --dry-run   # qué haría, sin guardar
```

`--cuts 5200,10400` para dar los cortes exactos (píxeles de la tira), `--png` para los tramos nuevos sin pérdida, `--quality` para JPEG o WebP (en JPEG, por defecto, la del original con sus mismas tablas) y `--panels` para detectar antes las viñetas. Los tramos nuevos ocupan casi lo mismo que los originales: medido en local con dos capítulos de webtoons comerciales, uno en JPEG (39 tramos cortados en 91) un 1,7 % más, en 9 s, y otro en PNG (37 tramos en 84) un 4,7 % más, en 72 s, porque el PNG se comprime al máximo (unos 0,9 s por tramo).

**El CBR solo es una entrada:** se extrae y el resultado siempre es un CBZ. Para extraerlo se usa `bsdtar` (libarchive, licencia BSD), que viene con macOS y BSD; en Linux se instala con `libarchive-tools`. Si no está, se prueba con 7-Zip o `unrar`. En el navegador, `importImages` y `writeCbz` funcionan igual con la lista de ficheros de un ZIP o de una carpeta elegida por el usuario.

### Línea de comandos

```sh
npx koma import "Tomo 3/" --rtl --lang ja --volume 3     # → "Tomo 3.cbz"
npx koma import "Número 12.cbr" --ltr                     # → "Número 12.cbz"
npx koma import "Episodio 27/" --webtoon --episode 27     # → tira vertical con viñetas detectadas
npx koma recut "Episodio 27.cbz" --force                  # tramos cortados entre viñetas
npx koma info "Mi tomo.cbz" --lang es-MX,en
```

```
Mi tomo.cbz
  Tipo:        Koma 0.1
  Título:      Episodio 1: Poción de vuelo
  Lectura:     izquierda a derecha, por páginas
  Contenido:   3 páginas, 7 viñetas, 10 regiones de texto
  Traducciones:
      en             en       en la imagen  100%  English (original)  (original)
    → es             es       texto        100%  Español  (human, Juanjo Faico)
  Elegida para es-MX, en: es
```

### OCR

```sh
npx koma ocr "Tomo 1.cbz" --lang es        # → «Tomo 1.koma.cbz» con la transcripción
```

Lee con PP-OCRv5 (PaddlePaddle, Apache-2.0), en tu equipo, el texto de los bocadillos y lo escribe en la transcripción (el texto rotulado en las imágenes, `source.tool` anotado). Si una página no tiene regiones de texto, antes detecta el texto (`--detect` en todas; `--panels` también las viñetas): con el modelo de detección de texto PP-OCRv5 det (4,8 MB, Apache-2.0, se descarga la primera vez), que encuentra también cartelas oscuras, texto suelto sobre el dibujo y onomatopeyas y descarta las caras que parecen bocadillos, y comprueba con el OCR las regiones nuevas dudosas. `--classic`, solo los bocadillos claros con contorno. `--device auto|gpu|cpu`: en automático, la primera vez mide si va más deprisa en la GPU o en la CPU de este equipo y lo recuerda. Es el mismo procesado que el del editor koma-studio: líneas, signos «¡» y «¿», palabras partidas con guion y, en español, las reglas del rotulado.

- Necesita `onnxruntime-node` (dependencia opcional, se instala con koma-js).
- El modelo del idioma (8–17 MB: alfabeto latino, chino y japonés horizontal, coreano o cirílico) se descarga la primera vez de Hugging Face, fijado por commit y comprobado por su huella, a la caché de koma (`~/Library/Caches/koma`, `~/.cache/koma`, `%LOCALAPPDATA%\koma` o `KOMA_CACHE`).
- **En español se revisa con diccionario** (`--no-dict` para no hacerlo): el Hunspell de LibreOffice del país de la etiqueta (`es-MX` → México; 23 países) y las 50.000 palabras más usadas en subtítulos (FrequencyWords). Corrige lo claro (un acento, una letra confundida o de más, «¡» leído como «I») y avisa de las palabras que no están en el diccionario; los nombres que se repiten valen. Los diccionarios (1,4 MB) se descargan la primera vez a la misma caché.
- Desde código: `ocrEngine(lang)`, `loadLexicon(lang)` y `readRegion` (koma-js/node), o el procesado universal (`readRegion`, `cleanSpanish`, `correctSpanish`…) con tu propio motor.

### Profundidad y paralaje

```sh
npx koma depth "Tomo 1.koma.cbz" --force     # mapas de las páginas que no tienen, en el mismo archivo
```

Calcula, en tu equipo, los mapas de profundidad del efecto de paralaje (extensión `depth`, spec §10.1) con Depth Anything V2 Small (Apache-2.0), y los guarda en `koma.pack`. Es el mismo cálculo que el del editor koma-studio: viñeta a viñeta, normalizado en cada una y sin contar los textos. Por eso conviene tener antes las viñetas y los textos revisados.

- Solo calcula las páginas sin mapa o con el mapa desactualizado (las viñetas o los textos cambiaron después). `--force` recalcula también los que están al día y permite sobrescribir el CBZ.
- Otras opciones: `--pages 1-5,8` para elegir páginas; `--panels` detecta antes las viñetas que falten; `--clear` quita los mapas.
- **Dónde se calcula:** en la GPU si ONNX Runtime la ofrece en el sistema (WebGPU en Mac; DirectML o CUDA donde los traiga), con el modelo fp16 (50 MB). Si falla, prueba con fp32 (99 MB), y si no, pasa a la CPU con el int8 (27 MB). `--device auto|gpu|gpu-f32|cpu` para elegir.
  - Es la misma elección que en el editor (`chooseDepthBackend`, `depthBackends`, `depthWorkers`, `detectWebDepthDevice`, universales).
  - Los modelos se descargan la primera vez a la caché de koma, fijados por commit y comprobados por su huella. Necesita `onnxruntime-node`.
- **Velocidad**, medida en un Mac con A18 Pro: 0,5 s por página en la GPU y 0,9 s en la CPU.
  - Core ML (el Neural Engine) a través de ONNX Runtime no compensa con este modelo: 1–6 s por página.
  - El Neural Engine de verdad pide el modelo Core ML de Apple desde código nativo: queda para la aplicación de escritorio.
- Desde código, en Node: `depthEngine({ device })` (dice en `backend` dónde calcula) y `computeDepth(ws, engine)` (koma-js/node).
- Para leer, `createParallax(canvas, { image, depth, panels, texts })` pinta el paralaje de una página con WebGL2 en cualquier lector web. Recibe la imagen y el mapa ya decodificados y devuelve `draw(x, y)`, con la postura (−1…1) por la intensidad.
  - Deja quietos los bordes, las calles y los textos, y nunca mezcla viñetas.
  - Sin efecto goma: amplía el mapa afilando los saltos entre una figura y su fondo, y rellena con el fondo el hueco que deja una figura al moverse.
  - Lo usa koma-studio.

### Servidor MCP (para una IA)

`koma mcp` es un servidor [MCP](https://modelcontextprotocol.io) por la entrada y salida estándar: una IA con visión prepara el cómic con herramientas de koma-js, revisando a ojo lo que se detecta automáticamente.

| Herramienta | Qué hace |
|---|---|
| `abrir_comic`, `resumen`, `cerrar` | Abrir un CBZ, una carpeta, un CBR, un PDF, un EPUB…; su estado (páginas sin viñetas o sin textos, mapas de profundidad, traducciones y cuánto llevan) |
| `ver_pagina` | La página o una zona con las viñetas (rojo) y los textos (azul) dibujados y numerados en orden de lectura, y la lista de sus ids, formas y textos |
| `detectar_vinetas`, `fijar_vinetas` | Detectarlas (en una tira vertical, la tira entera) y corregirlas en una página |
| `detectar_textos`, `fijar_textos` | Detectar el texto (con el modelo, por defecto: también cartelas oscuras, texto suelto y onomatopeyas; o el detector clásico; en la GPU o la CPU) y corregirlo (añadir lo que falta, quitar lo que sobra, ajustar formas y tipos) |
| `preparar_paginas` | Lo automático de una vez (viñetas, textos, OCR y profundidad), por tandas de tiempo máximo que siguen donde se quedó, y antes, si se pide, cuánto tardaría; después se revisa |
| `ver_motores` | Dónde se ejecuta cada cosa en este equipo (detección de texto, OCR, profundidad) y lo medido para elegir en automático; también volver a medir |
| `leer_ocr`, `ver_textos`, `escribir_textos` | OCR con la seguridad de cada texto (en español, revisado con diccionario); revisar y escribir la transcripción o una traducción |
| `revisar_textos` | Revisión con diccionario (español) de la transcripción o de una traducción: correcciones claras y palabras desconocidas; con `aplicar`, las escribe |
| `anadir_traduccion` | Una traducción nueva (la traduce la propia IA) |
| `ver_tira`, `cortar_tira` | En una tira vertical: los cortes entre tramos y qué parte cada uno, y volver a cortarla (mover solo los que parten algo, cortar de nuevo por los huecos o unos cortes dados; también simular) |
| `calcular_profundidad`, `ver_profundidad` | Mapas de profundidad para el paralaje (los que faltan o están desactualizados; también quitarlos), y la página junto a su mapa para comprobarlo |
| `editar_ficha`, `editar_indice` | Metadatos e índice de capítulos |
| `validar`, `guardar` | Validador de referencia y CBZ Koma (no sobrescribe sin pedirlo) |

Incluye unas instrucciones con el flujo de trabajo y un prompt, `preparar_comic`. Para usarlo con Claude Code:

```sh
claude mcp add koma -- node /ruta/a/koma-js/dist/cli.js mcp
```

o en Claude Desktop (`claude_desktop_config.json`):

```json
{ "mcpServers": { "koma": { "command": "node", "args": ["/ruta/a/koma-js/dist/cli.js", "mcp"] } } }
```

En Codex (`~/.codex/config.toml`; sin `default_tools_approval_mode`, Codex pide permiso en cada llamada y en `codex exec` las rechaza):

```toml
[mcp_servers.koma]
command = "node"
args = ["/ruta/a/koma-js/dist/cli.js", "mcp"]
default_tools_approval_mode = "approve"
```

En Antigravity: `agy mcp add koma node /ruta/a/koma-js/dist/cli.js mcp`; en modo no interactivo (`agy -p`), con el permiso `mcp(koma/*)` en `permissions.allow`.

Medido con 25 páginas de muestra (manga, cómic y webtoon en español; diciembre de 2026) y las instrucciones actuales: Claude Sonnet 5.5 con esfuerzo alto es lo más equilibrado (99,6 % de los textos bien transcritos sin contar Akira, rotulado a mano, y 97,7 % con él; ~0,25 $ por página a precio de API); Opus 5.5 (alto o medio) y Codex (gpt-6.2-sol, medio) dan la misma calidad, Opus a 0,40–0,57 $ por página y Codex con ~4 % del cupo semanal de ChatGPT Plus por las 25 páginas; Sonnet con esfuerzo medio es lo más barato (~0,19 $) y acierta 97–99 %, y Gemini 4 Hydrogen medio (Antigravity, cuenta gratuita) ronda el 98 % (el 97 % en Akira) y su cupo da para unas 20 páginas a la semana. A igual precio de suscripción (Max 5x cuesta cinco veces Plus), Sonnet alto y Codex dan para unas 800 y 625 páginas a la semana por cada 20 $ al mes, Opus medio unas 500 y Opus alto unas 360; en Claude frena antes el bloque de 5 h (~450 páginas con Sonnet alto). Los detalles, en la [D38 de koma](https://github.com/Klausus/koma/blob/main/docs/PROYECTO.md).

Nada se escribe en el disco hasta `guardar`. Necesita `@modelcontextprotocol/sdk` y `zod` (dependencias opcionales, se instalan con koma-js); `validar` usa el validador de referencia (`koma-validate`).

## API principal

| | |
|---|---|
| `openKoma(source, opts?)` | Abre un CBZ desde una fuente o desde bytes. Opciones: `limits`, `sidecarManifest`, `sidecarTranslations`, `sidecarPack`. |
| `book.isKoma`, `book.warnings` | Si tiene datos Koma válidos, y qué se ignoró al leer. |
| `book.metadata` | Título, serie, unidad (tomo, capítulo, episodio...), `readingDirection` y `layout`. |
| `book.pages` | Páginas con `panels` y `texts` en orden de lectura. |
| `book.pageImage(i)`, `book.pageInfo(i)` | Bytes y tipo de la imagen; tamaño real leyendo solo la cabecera. |
| `book.translations`, `book.translation(id)` | Traducciones disponibles y su contenido (con caché). |
| `book.chooseTranslation(prefs, recordada?)` | Selección normativa de la spec §6.3. |
| `book.title(id?)`, `book.contents` | Título en una traducción e índice de capítulos. |
| `book.strip()` + `stripY()` | Disposición de la tira vertical y posición de cada forma (spec §6.5). |
| `book.depthMap(i)`, `book.packFile(ruta)` | Mapa de profundidad de una página (extensión `depth`, spec §10.1) y recursos de `koma.pack` (§2.5), externo primero. |
| `importImages(files, opts)`, `writeCbz(manifest, files, sink)` | Importador y escritura de CBZ en streaming (universales). Con `pack`, escribe `koma.pack` sin comprimir; `buildPack` lo construye suelto. |
| `estimateDepth(página, infer)`, `motionMask`, `encodeDepthPng`, `DEPTH_MODELS` | Profundidad por viñeta para el paralaje (spec §10.1), con el modelo que aporta quien llama, máscara de movimiento del lector y modelos Depth Anything V2 Small fijados por commit y huella (universales). `depthKey` y `depthResourceName`: huella de viñetas y textos (para saber si un mapa está al día) y nombre del mapa en `koma.pack`. |
| `createParallax(canvas, página)` | Paralaje de una página con WebGL2, para lectores web. |
| `detectWebDepthDevice`, `depthBackends`, `chooseDepthBackend`, `depthWorkers` | Dónde calcular la profundidad: GPU (fp16 o fp32) o CPU, y cuántas páginas a la vez en el navegador (universales; en Node, `detectNodeDepthDevice`). |
| `depthEngine()`, `computeDepth(ws, engine)` (`koma-js/node`) | Profundidad en Node con ONNX Runtime (lo usan `koma depth` y `koma mcp`). |
| `importAcbf(files)`, `parseXml` | Importador de ACBF y lector de XML mínimo (universales). |
| `importDivina(files)`, `parseXywh` | Importador de Divina con Guided Navigation, y lector de fragmentos `#xywh` (universales). |
| `importMokuro(files, mokuro)` | Importador de Mokuro: volumen + contenido del `.mokuro` (universal). |
| `importPanelReader(files, json, { loadJson })` | Importador del JSON de viñetas de PanelReader (universal). |
| `importEpub(files)` | Importador de EPUB de cómic (universal). |
| `detectPanels(pixels, readingDirection)`, `orderPanels` | Viñetas de una página (rectángulos o polígonos) en orden de lectura (universal). |
| `buildComicInfo(manifest, translations, existing?)` | ComicInfo.xml coherente con koma.json (lo usa `writeCbz`). |
| `importPdf(source, { render, convert })` | Importador de PDF de páginas-imagen (universal; el renderizado lo aporta quien llama). |
| `transformImages(result, opts)`, `PRESETS`, `resizeArea` | Transformación opcional de las imágenes (universal; los codificadores los aporta quien llama). En Node: `transformPath`, `nodeEncoder`. |
| `importWebtoon(files, { decode })`, `detectStripPanels` | Importador de tira vertical y detección de viñetas (universales). |
| `stripCuts`, `stripGaps`, `cutCrosses`, `fitCuts`, `autoCuts`, `planRecut`, `composeTramo`, `defaultMaxHeight` | Volver a cortar la tira entre viñetas: cortes, huecos, el plan de los tramos nuevos y la imagen de cada uno (universales). En Node, `recutStrip(ws, cuts)`. |
| `encodePng(pixels, gray?, level?)`, `isGray(pixels)` | PNG de 8 bits RGB o gris, con el mejor filtro por fila (universal). |
| `encodeJpeg(pixels, opts)`, `jpegInfo(bytes)`, `jpegQualityTable(q)` | JPEG baseline propio: submuestreo del color (4:2:0 por defecto), Huffman optimizado y calidad IJG o las tablas de otro JPEG; y la cabecera de un JPEG (tablas, submuestreo, calidad estimada). Universales. A igual calidad, un 15–20 % menos que jpeg-js. |
| `importPath`, `importWebtoonPath`, `writeCbzFile` (`koma-js/node`) | Lo mismo desde disco: carpeta, CBZ o CBR. |
| `readRegion`, `cleanSpanish`, `correctSpanish`, `OCR_MODELS` | OCR: procesado de una región, reglas del español, corrección con diccionario y modelos PP-OCRv5 (universales; el motor lo aporta quien llama). |
| `DICTIONARIES`, `buildLexicon`, `reviewTexts` | Diccionarios del español (catálogo fijado por commit y huella), léxico (nspell) y revisión de unos textos (universales; en Node, `loadLexicon` los descarga). |
| `textDetEngine({ device })`, `ensureTextDetModel` (`koma-js/node`) | Detección de texto en Node con ONNX Runtime: en automático, lo más rápido de este equipo (GPU o CPU, medido una vez). `detectTextsIn(ws, pages, onPage, { det, ocr })` la usa. |
| `detectTextLines`, `groupTextLines`, `combineTextDetections`, `detectTextRegions`, `benchmarkTextDet`, `TEXT_DET_MODEL` | Detección de texto con PP-OCRv5 det (universal: quien llama ejecuta el modelo): líneas, regiones, combinación con los bocadillos y medida de velocidad. |
| `ocrEngine(lang)`, `openWorkspace`, `saveWorkspace` (`koma-js/node`) | OCR en Node con ONNX Runtime, y un cómic abierto para editarlo y guardarlo (lo usan `koma ocr` y `koma mcp`). |
| `renderOverlay(pixels, page)` | La página con las viñetas y los textos dibujados y numerados (universal). |
| `bbox`, `contains`, `canonicalLang`, `selectTranslation`... | Funciones sueltas de geometría e idioma. |
| `SPEC_VERSION`, `SPEC_COMMIT` | Versión de la especificación implementada y commit exacto de `koma`. |

`koma-js` **no valida** los archivos a fondo: para eso está el validador de referencia [`koma-validate`](https://github.com/Klausus/koma/tree/main/validator).

## Especificación

La especificación está en el submódulo [`vendor/koma`](https://github.com/Klausus/koma), fijado en un commit concreto. De ahí salen:

- **los datos normativos**: tabla de alias y tabla de respaldo regional. Al compilar se copian al paquete;
- **las pruebas**: los vectores de comportamiento y los ejemplos reales, que la librería tiene que pasar.

Para actualizar a una versión nueva de la especificación:

```sh
git -C vendor/koma fetch && git -C vendor/koma checkout <commit>
npm test
git add vendor/koma && git commit
```

## Desarrollo

```sh
git clone --recurse-submodules https://github.com/Klausus/koma-js.git
cd koma-js && npm install
npm test          # vectores, ZIP, ejemplos reales e importador (validado con koma-validate)
npm run typecheck
npm run build     # dist/
```

Requiere Node.js 22.18 o posterior, que ejecuta TypeScript sin compilar.

## Licencia

MIT o Apache-2.0, a tu elección: [`LICENSE-MIT`](LICENSE-MIT), [`LICENSE-APACHE`](LICENSE-APACHE). El OCR usa ONNX Runtime (MIT) y descarga los modelos PP-OCRv5 de PaddlePaddle (Apache-2.0); la revisión con diccionario, nspell (MIT), y descarga los diccionarios de LibreOffice (RLA-ES: MPL 1.1, LGPL 3 o GPL 3) y la lista de FrequencyWords (CC BY-SA 4.0); la profundidad descarga Depth Anything V2 Small (Apache-2.0); el servidor MCP, el SDK oficial de MCP (MIT) y zod (MIT). Los datos normativos incluidos derivan en parte de Unicode CLDR (Unicode License v3); ver [`LICENSE.md` de koma](https://github.com/Klausus/koma/blob/main/LICENSE.md).
