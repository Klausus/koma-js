# Registro de cambios

Formato basado en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/).

## [Sin publicar]

### 0.1.0

Primera versión. Implementa la especificación Koma 0.1 (submódulo `vendor/koma`).

- `openKoma` / `KomaBook`: páginas, viñetas, regiones de texto, traducciones, índice y metadatos. Lectura tolerante (spec §6.6), con vuelta a CBZ normal y ficheros externos (spec §2.3).
- Lector de ZIP propio de acceso aleatorio: ZIP64, `stored`/`deflate`, UTF-8/CP437, CRC32 y límites de seguridad.
- Fuentes: bytes, `Blob`/`File`, fichero en disco (`koma-js/node`) y HTTP con `Range`.
- Comportamiento normativo comprobado con los vectores de la especificación: idiomas, selección de traducción, rectángulos y tira vertical.
- Tamaño de imagen leyendo solo la cabecera (JPEG, PNG, WebP, GIF).
- Línea de comandos `koma info`.
