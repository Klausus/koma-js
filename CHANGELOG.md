# Registro de cambios

Formato basado en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/).

## [Sin publicar]

### Corregido

- `writeCbz` escribe el ZIP por su cuenta: la compresión en streaming de fflate 0.8.3 (`Zip` + `ZipDeflate`, nivel ≥ 6) corrompía algunos ficheros (lo detectó una fuente tipográfica real). Cada entrada comprimida se verifica antes de escribirla; tamaños y CRC van en la cabecera local (sin descriptores de datos) y se admite ZIP64.

### Importador

- `importImages` / `importPath`: carpeta de imágenes, CBZ o CBR sin `koma.json` → CBZ Koma de cómic o manga (`ltr`/`rtl`), con orden natural, tamaño real de cada página, detección de dobles páginas, metadatos de `ComicInfo.xml` y limpieza de basura de sistema. El CBR solo se usa como entrada (extracción con bsdtar, 7-Zip o unrar).
- `writeCbz` / `writeCbzFile`: escritura de CBZ en streaming, con `koma.json` primero e imágenes sin recomprimir.
- `koma import` en la línea de comandos.
- Índice de capítulos (`contents`) desde los marcadores `Bookmark` de `ComicInfo.xml`, con ids estables (`ch-12`, `ep-3`), portada (`FrontCover`) y `DoublePage`. Las páginas `Deleted` se conservan con aviso.
- Importador de webtoon (`importWebtoon`, `importWebtoonPath`, `koma import --webtoon`): tramos intactos, `layout: "scrolled"` y viñetas detectadas por los huecos uniformes a lo largo de la tira, con desbordamiento entre tramos (spec §6.5.1) o, si los anchos difieren, viñetas partidas con aviso.
- Decodificador PNG propio (`decodePng`) y JPEG con jpeg-js en Node.
- Importador ACBF (`importAcbf`; automático en `importPath` y `koma import`): viñetas, zonas de texto multidioma fusionadas por polígono, tipos, colores, zonas transparentes (`background: "none"`), inversión, rotación, títulos de página como índice, serie, traductores, `<reading-direction>` e imágenes en base64. Avisa de lo que Koma 0.1 no recoge. Probado en local con *Craphound*, el ejemplo oficial de ACBF.
- Webtoon con tramos WebP y GIF: en Node se analizan con una copia PNG temporal hecha por un programa del sistema (`convertToPng`: sips en macOS, PowerShell en Windows, dwebp, ImageMagick o ffmpeg en cualquiera); el CBZ guarda la imagen original. Un tramo que no se puede decodificar ya no detiene la detección de toda la tira: cuenta como contenido sin huecos, con aviso.
- El tamaño de las páginas se obtiene leyendo solo el principio de cada imagen (`probeImage`, `ZipReader.readHead`, `InputFile.readHead`), también en entradas comprimidas: unas 6 veces más rápido al importar un CBZ grande.
- `defaultReadingDirection`: dirección por defecto según el tipo de obra, sin pasar por encima de `ComicInfo.xml` (Mokuro → rtl, webtoon → ltr). Antes, Mokuro y webtoon ignoraban `<Manga>` de `ComicInfo.xml`.
- Divina: aviso de los campos de presentación del reproductor que se ignoran (`fit`, `clipped`, `viewportRatio`...).
- Dobles páginas (`markSpreads`): solo las que miden al menos 1,75 veces el ancho de una página normal del libro, y ninguna si la obra es apaisada (diapositivas). Comprobado en local con cinco tomos comerciales: todas sus páginas apaisadas eran dobles reales (1,84–2,28 veces).
- Detección de viñetas en páginas de cómic y manga (`detectPanels`): fondo estimado por el borde (también fondos negros), zonas de tinta conectadas, partición por huecos finos o puntos de contacto, descarte de marcos de página y elementos pequeños, y polígono para las viñetas inclinadas. Orden de lectura por cortes recursivos (`orderPanels`, X-Y cut) según el sentido de lectura. Probado en local con páginas de tomos comerciales (manga y cómic americano).
- Detección de bocadillos y cartelas (`detectBubbles`, `analyseBubbles`): zonas claras cerradas, sin tocar el borde, casi convexas y con texto dentro (letras de tamaño parecido, en líneas o columnas, de trazo negro). El tamaño de letra del rotulado de la página separa los bocadillos de las zonas claras del dibujo (caras, ropa); en páginas con poco texto se usa el de otras páginas del libro. Salen como elipse, rectángulo (`caption`) o polígono. Probado en local con manga, cómic americano y webtoon.
- Datos de catálogo (spec D26): tipos (`Creator`, `synopsis`, `categories`, `genres`, `tags`), vocabularios con etiquetas (`catalog.ts`) e importación desde `ComicInfo.xml`, EPUB, ACBF, Divina y PDF. El `ComicInfo.xml` que se escribe incluye `Summary`, la autoría por roles, `Genre` y `Tags`. `koma info` muestra autoría, categorías, géneros, etiquetas y sinopsis (de la traducción elegida).
- `writeCbz` escribe un `ComicInfo.xml` coherente con `koma.json` (`buildComicInfo`): título, serie, tomo o número, traductor, idioma, sentido de lectura, ISBN y, en `Pages`, portada, dobles páginas, capítulos y tamaños. Si el cómic traía uno, lo conserva y solo actualiza esos campos. `--no-comicinfo` o `comicInfo: false` para no escribirlo.
- Importador EPUB (`importEpub`; automático en `importPath` y `koma import` con `.epub`, `.kepub.epub` o `.kepub`): imágenes del spine sin recomprimir, sentido de lectura, posición en la doble página, índice (nav o NCX), título, idioma, serie y número, y portada. No importa el "Panel View" de KCC (rejilla fija, no viñetas) y rechaza los EPUB con DRM.
- Importador PanelReader (`importPanelReader`; automático en `importPath` y `koma import` si el cómic tiene `<nombre>.json` de PanelReader al lado o en `panel_result/`, o pasando el JSON): viñetas, sentido de lectura y capítulos, en todas las variantes que lee el plugin.
- Transformación opcional de las imágenes al importar (`transformImages`, `transformPath`; `koma import --preset tablet|movil|ereader-bn|ligero`, o `--format`, `--quality`, `--max-height`, `--max-width`, `--gray`): reducción por áreas, escala de grises, JPEG y PNG propios y WebP con un programa del sistema. Conserva el original cuando recomprimir no reduce. Las viñetas y regiones no cambian (coordenadas proporcionales).
- Importador PDF (`importPdf`; automático en `importPath` y `koma import` con un `.pdf`): páginas-imagen extraídas sin recomprimir (JPEG byte a byte; imágenes sin pérdida como PNG), renderizado de las demás con PDFKit (macOS), pdftoppm, mutool o Ghostscript, título, marcadores como índice y `/Direction /R2L`. Lector de PDF propio: índice clásico y en flujo, objetos comprimidos, actualizaciones incrementales y reconstrucción del índice. Probado en local con un PDF comercial (39 páginas) y uno generado con PDFKit.
- Lector de XML mínimo (`parseXml`), sin expansión de entidades del documento.
- Importador Divina (`importDivina`; automático en `importPath` y `koma import` para carpetas, `.divina`, CBZ o `manifest.json`): páginas con su tamaño real, metadatos, índice aplanado, viñetas y bocadillos de Guided Navigation (`#xywh` en porcentaje o píxeles) con texto por idioma, y renombrado de páginas si su orden natural no es el de lectura. Probado en local con el ejemplo de cómic accesible de Readium.
- Importador Mokuro (`importMokuro`; automático en `importPath` y `koma import` con un `.mokuro` o con el volumen que lo tiene al lado): regiones de texto con la transcripción del OCR, serie, tomo e identificadores. Probado en local con el volumen de prueba de Mokuro.
- Detección afinada tras probarla en local con webtoons comerciales (no incluidos): streaming (`StripDetector`, memoria acotada), huecos solo del color de fondo de la tira y sin píxeles sueltos (bocadillos enteros, fondos lisos), unión de las líneas de una cartela, e índice desde subcarpetas (`Capítulo 01/` → `ch-1`). Números de capítulo normalizados en todos los importadores.
- Las pruebas validan cada resultado con el validador de referencia de la especificación (`koma-validate`, desde el submódulo).
- OCR (PP-OCRv5): el procesado de koma-studio pasa a koma-js (`readRegion`, líneas, signos «¡» y «¿», guiones, reglas del español, corrección con diccionario, `OCR_MODELS`) y, en Node, `ocrEngine` con ONNX Runtime (dependencia opcional) y los modelos descargados a la caché de koma. `koma ocr` detecta los bocadillos que falten, lee el texto y lo escribe en la transcripción. Revisión con diccionario en español (`DICTIONARIES`, `buildLexicon`, `reviewTexts`; en Node, `loadLexicon`), por defecto en `koma ocr` y en el MCP (`leer_ocr`, `revisar_textos`).
- Espacio de trabajo en Node (`openWorkspace`, `saveWorkspace`, detectar viñetas y textos, traducciones, OCR) y `renderOverlay` (la página con lo marcado, numerado).
- Servidor MCP (`koma mcp`): abrir, ver páginas con lo marcado, detectar y corregir viñetas y bocadillos, OCR, textos, traducciones, ficha, índice, validar y guardar. El SDK de MCP y zod son dependencias opcionales.
  - Probado con Claude Code, Codex y Antigravity. Los puntos de los polígonos ya no se describen como tupla: Codex descartaba `fijar_vinetas` y `fijar_textos`.
  - Instrucciones afinadas tras medir con 25 páginas: transcribir letra a letra y signo a signo sin corregir al rotulista, revisar cada texto de cerca, un bocadillo por región y un criterio para las onomatopeyas con traducción rotulada.
  - `ver_tira` y `cortar_tira`: en una tira vertical, ver los cortes entre tramos y qué parte cada uno, y volver a cortarla (ajustar, cortar de nuevo o cortes dados; también simular).
- Codificador JPEG propio (`encodeJpeg`, universal): submuestreo del color (4:2:0 por defecto, como libjpeg y los navegadores), Huffman optimizado para cada imagen y calidad IJG o las tablas de cuantización de otro JPEG. `jpegInfo` lee la cabecera de un JPEG (tablas, submuestreo y calidad estimada). `nodeEncoder` lo usa en lugar de jpeg-js: a igual calidad, un 15–20 % menos (en los presets de `koma import`, por ejemplo). `encodePng` admite el nivel de compresión.
- Volver a cortar la tira también fuera del editor: `composeTramo` (la imagen de un tramo nuevo en JavaScript puro, con escalado si los anchos difieren), `recutStrip` en el espacio de trabajo de Node (tramos nuevos en JPEG con las tablas del original, o PNG con la compresión máxima: casi el mismo tamaño que los originales), exportado en `koma-js/node` junto con el resto del espacio de trabajo (`openWorkspace`, `computeDepth`…, que el README ya daba por exportados), `koma recut` en la línea de órdenes, `defaultMaxHeight` e `isGray`.
- Profundidad y paralaje desde koma-studio:
  - `DEPTH_MODELS` (Depth Anything V2 Small int8, fp16 y fp32, fijados por commit y huella), `checkDepthOutput`, `depthKey` y `depthResourceName`.
  - `createParallax`: el paralaje con WebGL2, sin efecto goma (mapa ampliado con los saltos afilados y huecos rellenos con el fondo).
  - En Node, `depthEngine` con ONNX Runtime. El espacio de trabajo lee y escribe `koma.pack` (también el externo), sabe qué mapas están desactualizados y calcula los que faltan (`computeDepth`).
  - `koma depth`, y en el MCP `calcular_profundidad` y `ver_profundidad`.
  - Dónde calcular (`depth-device`): GPU con fp16 o fp32, o CPU con int8, la elección por defecto, las GPU que fallaron y las páginas a la vez; detección con WebGPU en el navegador. En Node, `depthEngine` usa la GPU de ONNX Runtime (WebGPU, DirectML o CUDA) y pasa a la siguiente vía si falla; `koma depth --device`.
- `saveWorkspace` escribe a un temporal y lo renombra al final: guardar sobre el CBZ abierto (`koma ocr --force` en un CBZ Koma) lo truncaba mientras se leían sus imágenes.
- Volver a cortar la tira vertical entre viñetas (`stripCuts`, `stripGaps`, `cutCrosses`, `fitCuts`, `autoCuts`, `planRecut`): cortes actuales, huecos, ajuste de los cortes que parten una viñeta, cortes desde cero con un alto máximo, y el plan de los tramos nuevos (qué trozo de cada original va en cada uno, tramos que se conservan, viñetas y textos reubicados con desbordamiento, índice, ids e imágenes renumerados). Sin píxeles: las imágenes las compone quien lo usa.

### 0.1.0

Primera versión. Implementa la especificación Koma 0.1 (submódulo `vendor/koma`).

- `openKoma` / `KomaBook`: páginas, viñetas, regiones de texto, traducciones, índice y metadatos. Lectura tolerante (spec §6.6), con vuelta a CBZ normal y ficheros externos (spec §2.3).
- Lector de ZIP propio de acceso aleatorio: ZIP64, `stored`/`deflate`, UTF-8/CP437, CRC32 y límites de seguridad.
- Fuentes: bytes, `Blob`/`File`, fichero en disco (`koma-js/node`) y HTTP con `Range`.
- Comportamiento normativo comprobado con los vectores de la especificación: idiomas, selección de traducción, rectángulos y tira vertical.
- Tamaño de imagen leyendo solo la cabecera (JPEG, PNG, WebP, GIF).
- Línea de comandos `koma info`.
