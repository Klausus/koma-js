# Ficheros de prueba

| Fichero | Origen | Licencia |
|---|---|---|
| `rar4.cbr` | `libarchive/test/test_read_format_rar.rar.uu` de [libarchive](https://github.com/libarchive/libarchive) v3.7.4, decodificado | BSD de 2 cláusulas: según su `COPYING`, la distribución de libarchive en conjunto está sujeta a ese aviso. Copia íntegra en [`LICENSE-libarchive`](LICENSE-libarchive) |
| `CaveatBrush-Regular.ttf` | Fuente *Caveat Brush* de [Google Fonts](https://github.com/google/fonts/tree/main/ofl/caveatbrush), sin modificar | SIL Open Font License 1.1 ([`OFL-CaveatBrush.txt`](OFL-CaveatBrush.txt)) |
| `rar5.cbr` | `libarchive/test/test_read_format_rar5_stored.rar.uu` de libarchive v3.7.4, decodificado | Ídem |

Sirven para probar la extracción de CBR (RAR4 y RAR5) sin depender de la herramienta propietaria `rar`, que es la única que puede crear archivos RAR. No contienen imágenes: el importador debe extraerlos y avisar de que no hay páginas.

`CaveatBrush-Regular.ttf` reproduce un fallo real de fflate 0.8.3: su compresión en streaming (`Zip` + `ZipDeflate`, nivel ≥ 6) genera un flujo corrupto con este fichero. Por eso `writeCbz` escribe el ZIP por su cuenta y verifica cada entrada comprimida.
