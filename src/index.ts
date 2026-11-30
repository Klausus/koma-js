// koma-js: lectura de archivos Koma (CBZ con koma.json) en el navegador y en Node.
import spec from './data/spec-version.json' with { type: 'json' };

/** Versión de la especificación implementada y commit exacto del repositorio koma. */
export const SPEC_VERSION: string = spec.spec;
export const SPEC_COMMIT: string = spec.commit;

export { KomaBook, openKoma, isSafePath, SUPPORTED_MAJOR } from './book.ts';
export type { OpenKomaOptions, BookPage, BookTranslation, BookMetadata } from './book.ts';
export { bytesSource, blobSource, httpSource } from './sources.ts';
export type { RandomAccessSource, HttpSourceOptions } from './sources.ts';
export { ZipReader, ZipError, DEFAULT_LIMITS, crc32 } from './zip.ts';
export type { ZipEntry, ZipLimits } from './zip.ts';
export { canonicalCase, canonicalLang, suspiciousLang } from './lang.ts';
export { comparisonForm, fallbackChain, selectTranslation } from './select.ts';
export type { Candidate } from './select.ts';
export { bbox, contains, extent, stripLayout, stripY } from './geometry.ts';
export type { Box, Extent, StripLayout } from './geometry.ts';
export { imageInfo, mediaTypeOf, probeImage } from './imagesize.ts';
export type { ImageInfo } from './imagesize.ts';
export { parseComicInfo } from './comicinfo.ts';
export { importImages, isJunk, markSpreads, parseBookmark, ImportError } from './import.ts';
export type { InputFile, ImportOptions, ImportResult } from './import.ts';
export { writeCbz, writeCbzBytes } from './write.ts';
export { buildComicInfo, comicInfoFields } from './comicinfo-write.ts';
export { importWebtoon, detectStripPanels, assignPanels, StripDetector } from './webtoon.ts';
export type { WebtoonOptions, DetectionOptions, StripPanel } from './webtoon.ts';
export { decodePng } from './pixels.ts';
export { importAcbf } from './acbf.ts';
export type { AcbfImportResult } from './acbf.ts';
export { importDivina, isDivinaManifest, findDivinaManifest, parseXywh } from './divina.ts';
export type { DivinaImportResult } from './divina.ts';
export { importMokuro, isMokuro, volumeUnit } from './mokuro.ts';
export type { MokuroImportResult } from './mokuro.ts';
export { importPdf } from './pdfimport.ts';
export { importPanelReader, isPanelReaderJson } from './panelreader.ts';
export { importEpub, isEpub } from './epub.ts';
export type { PanelReaderOptions } from './panelreader.ts';
export { PRESETS, PRESET_ALIASES, resolveTransform, resizeArea, targetSize, transformImages } from './transform.ts';
export type { Encoder, ImageFormat, ImageTransform, Preset, TransformOptions, TransformResult, TransformStats } from './transform.ts';
export { encodePng } from './png.ts';
export type { PdfImportOptions } from './pdfimport.ts';
export { PdfDocument, PdfError } from './pdf.ts';
export { parseXml, child, childrenOf, textOf, XmlError } from './xml.ts';
export type { XmlElement } from './xml.ts';
export type { Pixels, Decoder } from './pixels.ts';
export type { Sink, WriteOptions } from './write.ts';
export type { ComicInfo, ComicInfoPage } from './comicinfo.ts';
export type * from './types.ts';
