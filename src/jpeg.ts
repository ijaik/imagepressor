import type { ImageMetadata } from "./types";
import {
  EXIF_PREFIX,
  hasBytesAt,
  ICC_PREFIX,
  parseTiffHeader,
  sniffImageContainer,
  toDataView,
} from "./utils";
export type { ImageMetadata } from "./types";
const METADATA_WINDOW_SIZE = 256 * 1024;
const MAX_ICC_CHUNK_BYTES = 65535 - 2 - ICC_PREFIX.length - 2; // 65519 bytes per APP2 chunk
const ASCII_DECODER = new TextDecoder("ascii");
const UTF16_BE_DECODER = new TextDecoder("utf-16be");
export type MetadataEntryKind =
  | "jpeg-app1"
  | "jpeg-app2"
  | "webp-exif"
  | "webp-iccp";
export interface MetadataEntry {
  kind: MetadataEntryKind;
  /**
   * JPEG entries hold the full APPn segment (marker + length + payload).
   * WebP entries hold the raw chunk payload (no fourCC, no chunk size).
   */
  bytes: Uint8Array;
}
export interface ExtractedMetadata {
  /** Normalized raw TIFF bytes (orientation set to 1), without APP1 or Exif\0\0. */
  exifTiff?: Uint8Array;
  /** Contiguous raw ICC profile bytes. */
  iccProfile?: Uint8Array;
  /** Extra JPEG APP1/APP2 segments (e.g. XMP, MPF) for JPEG -> JPEG passthrough. */
  extraJpegSegments: Uint8Array[];
}
export type IccColorSpaceKind = "srgb" | "display-p3" | "other" | "unknown";
function copyWindowBytes(
  view: DataView,
  start: number,
  end: number,
): Uint8Array {
  return new Uint8Array(
    view.buffer.slice(view.byteOffset + start, view.byteOffset + end),
  );
}
/**
 * Walks JPEG APPn segments. When a segment extends past the 256 KB window the
 * header is still read, the segment is sliced directly from the file, and the
 * walk re-slices at the next offset — so long APP chains are not truncated.
 */
async function* walkJpeg(
  fileOrBlob: Blob,
  initialView: DataView,
): AsyncGenerator<MetadataEntry> {
  let base = 0;
  let view = initialView;
  let offset = 2;
  while (true) {
    if (offset + 4 > view.byteLength) {
      const nextBase = base + offset;
      if (nextBase + 4 > fileOrBlob.size) return;
      const buffer = await fileOrBlob
        .slice(nextBase, nextBase + METADATA_WINDOW_SIZE)
        .arrayBuffer();
      if (buffer.byteLength < 4) return;
      base = nextBase;
      view = new DataView(buffer);
      offset = 0;
      continue;
    }
    const marker = view.getUint16(offset);
    if (
      marker === 0xffda ||
      marker === 0xffd9 ||
      (marker & 0xff00) !== 0xff00
    ) {
      return;
    }
    const segLength = view.getUint16(offset + 2);
    if (segLength < 2) return;
    const segmentEnd = offset + 2 + segLength;
    const absoluteEnd = base + segmentEnd;
    if (absoluteEnd > fileOrBlob.size) return;
    // Preserve APP1 (0xFFE1: Exif / XMP) and APP2 (0xFFE2: ICC color profile)
    if (marker === 0xffe1 || marker === 0xffe2) {
      const bytes =
        segmentEnd <= view.byteLength
          ? copyWindowBytes(view, offset, segmentEnd)
          : new Uint8Array(
              await fileOrBlob.slice(base + offset, absoluteEnd).arrayBuffer(),
            );
      yield {
        kind: marker === 0xffe1 ? "jpeg-app1" : "jpeg-app2",
        bytes,
      };
    }
    offset = segmentEnd;
  }
}
/**
 * Walks WebP RIFF chunks using chunk-hopping, reading 8-byte headers (and only
 * the metadata payloads) so multi-megabyte pixel frames are never loaded.
 */
async function* walkWebp(
  fileOrBlob: Blob,
  initialView: DataView,
): AsyncGenerator<MetadataEntry> {
  const fileSize = fileOrBlob.size;
  let offset = 12;
  while (offset + 8 <= fileSize) {
    let fourCC: number;
    let chunkDataSize: number;
    if (offset + 8 <= initialView.byteLength) {
      fourCC = initialView.getUint32(offset, false);
      chunkDataSize = initialView.getUint32(offset + 4, true);
    } else {
      const headerBuf = await fileOrBlob
        .slice(offset, offset + 8)
        .arrayBuffer();
      if (headerBuf.byteLength < 8) return;
      const headerView = new DataView(headerBuf);
      fourCC = headerView.getUint32(0, false);
      chunkDataSize = headerView.getUint32(4, true);
    }
    // Use arithmetic instead of `~1` because JS bitwise ops truncate lengths >= 2^31 to negative Int32.
    const paddedSize = chunkDataSize + (chunkDataSize & 1);
    const isExif = fourCC === 0x45584946;
    const isIcc = fourCC === 0x49434350;
    if ((isExif && chunkDataSize >= 6) || isIcc) {
      const dataStart = offset + 8;
      const dataEnd = dataStart + chunkDataSize;
      if (dataEnd > fileSize) return;
      if (chunkDataSize > 0) {
        const bytes =
          dataEnd <= initialView.byteLength
            ? copyWindowBytes(initialView, dataStart, dataEnd)
            : new Uint8Array(
                await fileOrBlob.slice(dataStart, dataEnd).arrayBuffer(),
              );
        yield { kind: isExif ? "webp-exif" : "webp-iccp", bytes };
      }
    }
    const nextOffset = offset + 8 + paddedSize;
    if (nextOffset <= offset) return;
    offset = nextOffset;
  }
}
/**
 * Single traversal used by `extractMetadataSegments`, `extractImageMetadata`,
 * and `getImageMetadata`, so parser fixes only ever need to be made once.
 */
async function* walkMetadata(fileOrBlob: Blob): AsyncGenerator<MetadataEntry> {
  const windowSize = Math.min(fileOrBlob.size, METADATA_WINDOW_SIZE);
  const buffer = await fileOrBlob.slice(0, windowSize).arrayBuffer();
  const view = new DataView(buffer);
  const container = sniffImageContainer(view);
  if (container === "jpeg") yield* walkJpeg(fileOrBlob, view);
  else if (container === "webp") yield* walkWebp(fileOrBlob, view);
}
function wrapExifAsApp1(chunkData: Uint8Array): Uint8Array | null {
  const tiffBytes = hasBytesAt(chunkData, 0, EXIF_PREFIX)
    ? chunkData.subarray(EXIF_PREFIX.length)
    : chunkData;
  // 0xFFE1 + len + 'Exif\0\0' + TIFF; JPEG APPn length is 16-bit unsigned.
  const app1Length = 2 + EXIF_PREFIX.length + tiffBytes.length;
  if (app1Length > 0xffff) return null;
  const app1 = new Uint8Array(2 + app1Length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (app1Length >> 8) & 0xff;
  app1[3] = app1Length & 0xff;
  app1.set(EXIF_PREFIX, 4);
  app1.set(tiffBytes, 4 + EXIF_PREFIX.length);
  return app1;
}
function wrapIccAsApp2(iccBytes: Uint8Array): Uint8Array[] {
  const chunkCount = Math.max(
    1,
    Math.ceil(iccBytes.length / MAX_ICC_CHUNK_BYTES),
  );
  if (chunkCount > 255) return [];
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const slice = iccBytes.subarray(
      i * MAX_ICC_CHUNK_BYTES,
      (i + 1) * MAX_ICC_CHUNK_BYTES,
    );
    const app2Length = 2 + ICC_PREFIX.length + 2 + slice.length;
    const app2 = new Uint8Array(2 + app2Length);
    app2[0] = 0xff;
    app2[1] = 0xe2;
    app2[2] = (app2Length >> 8) & 0xff;
    app2[3] = app2Length & 0xff;
    app2.set(ICC_PREFIX, 4);
    app2[4 + ICC_PREFIX.length] = i + 1;
    app2[4 + ICC_PREFIX.length + 1] = chunkCount;
    app2.set(slice, 4 + ICC_PREFIX.length + 2);
    chunks.push(app2);
  }
  return chunks;
}
function mergeJpegIccChunks(iccSegments: Uint8Array[]): Uint8Array | undefined {
  if (iccSegments.length === 0) return undefined;
  const ordered =
    iccSegments.length === 1
      ? iccSegments
      : iccSegments.toSorted((a, b) => a[16] - b[16]);
  const totalLen = ordered.reduce(
    (sum, s) => sum + Math.max(0, s.length - 18),
    0,
  );
  if (totalLen === 0) return undefined;
  const merged = new Uint8Array(totalLen);
  let pos = 0;
  for (const s of ordered) {
    if (s.length <= 18) continue;
    merged.set(s.subarray(18), pos);
    pos += s.length - 18;
  }
  return merged;
}
function normalizeTiffOrientation(view: DataView, tiffStart: number): boolean {
  const header = parseTiffHeader(view, tiffStart);
  if (!header) return false;
  const { isLittleEndian, ifdStart } = header;
  const tagCount = view.getUint16(ifdStart, isLittleEndian);
  for (let i = 0; i < tagCount; i++) {
    const entryOffset = ifdStart + 2 + i * 12;
    if (entryOffset + 12 > view.byteLength) break;
    const tagId = view.getUint16(entryOffset, isLittleEndian);
    const type = view.getUint16(entryOffset + 2, isLittleEndian);
    const count = view.getUint32(entryOffset + 4, isLittleEndian);
    if (tagId === 0x0112 && type === 3 && count === 1) {
      view.setUint16(entryOffset + 8, 1, isLittleEndian);
      return true;
    }
  }
  return false;
}
/**
 * Extracts format-agnostic EXIF TIFF and ICC profile data (plus extra JPEG
 * segments for JPEG -> JPEG) without round-tripping WebP payloads through
 * synthetic JPEG APPn headers.
 */
export async function extractImageMetadata(
  fileOrBlob: Blob,
): Promise<ExtractedMetadata> {
  const result: ExtractedMetadata = { extraJpegSegments: [] };
  const jpegIccChunks: Uint8Array[] = [];
  for await (const entry of walkMetadata(fileOrBlob)) {
    switch (entry.kind) {
      case "jpeg-app1": {
        if (hasBytesAt(entry.bytes, 4, EXIF_PREFIX) && !result.exifTiff) {
          const tiff = entry.bytes.slice(10);
          normalizeTiffOrientation(toDataView(tiff), 0);
          result.exifTiff = tiff;
        } else {
          result.extraJpegSegments.push(entry.bytes);
        }
        break;
      }
      case "jpeg-app2": {
        if (entry.bytes.length >= 18 && hasBytesAt(entry.bytes, 4, ICC_PREFIX)) {
          jpegIccChunks.push(entry.bytes);
        } else {
          result.extraJpegSegments.push(entry.bytes);
        }
        break;
      }
      case "webp-exif": {
        if (!result.exifTiff) {
          const tiff = hasBytesAt(entry.bytes, 0, EXIF_PREFIX)
            ? entry.bytes.slice(EXIF_PREFIX.length)
            : entry.bytes;
          normalizeTiffOrientation(toDataView(tiff), 0);
          result.exifTiff = tiff;
        }
        break;
      }
      case "webp-iccp": {
        if (!result.iccProfile) result.iccProfile = entry.bytes;
        break;
      }
    }
  }
  if (!result.iccProfile && jpegIccChunks.length > 0) {
    result.iccProfile = mergeJpegIccChunks(jpegIccChunks);
  }
  return result;
}
/**
 * Serializes extracted metadata into JPEG APP1/APP2 segments for JPEG output.
 */
export function buildJpegMetadataSegments(
  meta: ExtractedMetadata,
  includeIcc = true,
): Uint8Array[] {
  const segments: Uint8Array[] = [];
  if (meta.exifTiff) {
    const app1 = wrapExifAsApp1(meta.exifTiff);
    if (app1) segments.push(app1);
  }
  if (includeIcc && meta.iccProfile) {
    segments.push(...wrapIccAsApp2(meta.iccProfile));
  }
  segments.push(...meta.extraJpegSegments);
  return segments;
}
/**
 * Inspects an ICC profile's header and 'desc' tag to determine whether it
 * describes sRGB, Display P3, or another color space (e.g. AdobeRGB, CMYK).
 */
export function detectIccColorSpace(icc: Uint8Array): IccColorSpaceKind {
  if (icc.length < 132) return "unknown";
  const view = toDataView(icc);
  // Check ICC signature 'acsp' at offset 36
  if (view.getUint32(36, false) !== 0x61637370) return "unknown";
  // Data color space must be 'RGB ' (0x52474220) to match canvas 2D spaces
  if (view.getUint32(16, false) !== 0x52474220) return "other";
  const tagCount = Math.min(view.getUint32(128, false), 200);
  for (let i = 0; i < tagCount; i++) {
    const entry = 132 + i * 12;
    if (entry + 12 > icc.length) break;
    if (view.getUint32(entry, false) !== 0x64657363) continue; // 'desc'
    const offset = view.getUint32(entry + 4, false);
    const size = view.getUint32(entry + 8, false);
    if (size < 12 || offset + size > icc.length) break;
    const typeSig = view.getUint32(offset, false);
    let desc = "";
    if (typeSig === 0x64657363) {
      // ICC v2 'desc'
      const asciiLen = view.getUint32(offset + 8, false);
      const end = Math.min(offset + 12 + asciiLen, offset + size);
      if (end > offset + 12) {
        const slice = icc.subarray(offset + 12, end);
        const nul = slice.indexOf(0);
        desc = ASCII_DECODER.decode(nul === -1 ? slice : slice.subarray(0, nul));
      }
    } else if (typeSig === 0x6d6c7563 && offset + 28 <= icc.length) {
      // ICC v4 'mluc'
      const recordCount = view.getUint32(offset + 8, false);
      const recordSize = view.getUint32(offset + 12, false);
      if (recordCount >= 1 && recordSize >= 12) {
        const strLen = view.getUint32(offset + 20, false);
        const strRel = view.getUint32(offset + 24, false);
        const strStart = offset + strRel;
        const strEnd = Math.min(strStart + strLen, offset + size);
        if (strStart >= offset && strEnd > strStart) {
          desc = UTF16_BE_DECODER.decode(icc.subarray(strStart, strEnd));
        }
      }
    }
    const lower = desc.trim().toLowerCase();
    if (
      lower.includes("display p3") ||
      lower.includes("display-p3") ||
      /\bp3\b/.test(lower)
    ) {
      return "display-p3";
    }
    if (lower.includes("srgb")) return "srgb";
    if (lower.length > 0) return "other";
    break;
  }
  return "unknown";
}
/**
 * Extracts raw EXIF (APP1 / RIFF EXIF) and ICC Profile (APP2 / RIFF ICCP)
 * metadata segments from a JPEG or WebP file, normalized to JPEG APP segments.
 * EXIF orientation is normalized to 1 on the returned copy.
 */
export async function extractMetadataSegments(
  fileOrBlob: Blob,
): Promise<Uint8Array[]> {
  const segments: Uint8Array[] = [];
  for await (const entry of walkMetadata(fileOrBlob)) {
    switch (entry.kind) {
      case "jpeg-app1": {
        normalizeExifOrientation(entry.bytes);
        segments.push(entry.bytes);
        break;
      }
      case "jpeg-app2": {
        segments.push(entry.bytes);
        break;
      }
      case "webp-exif": {
        const app1 = wrapExifAsApp1(entry.bytes);
        if (app1) {
          normalizeExifOrientation(app1);
          segments.push(app1);
        }
        break;
      }
      case "webp-iccp": {
        segments.push(...wrapIccAsApp2(entry.bytes));
        break;
      }
    }
  }
  return segments;
}
/**
 * Normalizes the EXIF Orientation tag to 1 (normal / top-left) in place.
 */
export function normalizeExifOrientation(segment: Uint8Array): boolean {
  if (
    segment.length < 14 ||
    segment[0] !== 0xff ||
    segment[1] !== 0xe1 ||
    !hasBytesAt(segment, 4, EXIF_PREFIX)
  ) {
    return false;
  }
  return normalizeTiffOrientation(toDataView(segment), 10);
}
/**
 * Injects raw original metadata segments into a canvas-compressed JPEG blob.
 */
export async function spliceMetadataIntoBlob(
  compressedBlob: Blob,
  metadataSegments: Uint8Array[],
): Promise<Blob> {
  if (metadataSegments.length === 0) return compressedBlob;
  const headSize = Math.min(compressedBlob.size, 65536);
  const headBuffer = await compressedBlob.slice(0, headSize).arrayBuffer();
  const headBytes = new Uint8Array(headBuffer);
  const headView = new DataView(headBuffer);
  if (headView.byteLength < 4 || headView.getUint16(0) !== 0xffd8) {
    return compressedBlob;
  }
  let startOffset = 2; // After SOI (0xFFD8)
  if (headView.byteLength >= 6 && headView.getUint16(2) === 0xffe0) {
    const jfifLen = headView.getUint16(4);
    if (jfifLen >= 2 && 4 + jfifLen <= compressedBlob.size) {
      startOffset = 4 + jfifLen;
    }
  }
  // If we are injecting an ICC profile, strip any browser-emitted APP2 ICC
  // segments at the start of the JPEG so we do not emit duplicate profiles.
  const injectsIcc = metadataSegments.some(
    (s) =>
      s.length >= 18 &&
      s[0] === 0xff &&
      s[1] === 0xe2 &&
      hasBytesAt(s, 4, ICC_PREFIX),
  );
  const parts: BlobPart[] = [compressedBlob.slice(0, startOffset)];
  const segmentBuffers: BlobPart[] = metadataSegments.map(
    (s) =>
      s.buffer.slice(s.byteOffset, s.byteOffset + s.byteLength) as ArrayBuffer,
  );
  parts.push(...segmentBuffers);
  let bodyStart = startOffset;
  if (injectsIcc && bodyStart + 4 <= headView.byteLength) {
    let cursor = bodyStart;
    const keptHeaders: BlobPart[] = [];
    let strippedAny = false;
    while (cursor + 4 <= headView.byteLength) {
      const marker = headView.getUint16(cursor);
      if (marker < 0xffe0 || marker > 0xffef) break;
      const segLen = headView.getUint16(cursor + 2);
      if (segLen < 2 || cursor + 2 + segLen > headView.byteLength) break;
      const segEnd = cursor + 2 + segLen;
      const isIccApp2 =
        marker === 0xffe2 &&
        segLen >= 2 + ICC_PREFIX.length &&
        hasBytesAt(headBytes, cursor + 4, ICC_PREFIX);
      if (isIccApp2) {
        strippedAny = true;
      } else {
        keptHeaders.push(headBuffer.slice(cursor, segEnd));
      }
      cursor = segEnd;
    }
    if (strippedAny) {
      parts.push(...keptHeaders);
      bodyStart = cursor;
    }
  }
  parts.push(compressedBlob.slice(bodyStart));
  return new Blob(parts, {
    type: compressedBlob.type || "image/jpeg",
  });
}
/**
 * Inspects raw JPEG or WebP markers/chunks to extract camera info, orientation, and
 * whether an ICC color profile is embedded.
 */
export async function getImageMetadata(
  fileOrBlob: Blob,
): Promise<ImageMetadata> {
  const result: ImageMetadata = {
    hasExif: false,
    hasIccProfile: false,
    colorSpace: "sRGB (Standard)",
  };
  for await (const entry of walkMetadata(fileOrBlob)) {
    if (entry.kind === "jpeg-app1") {
      if (hasBytesAt(entry.bytes, 4, EXIF_PREFIX)) {
        result.hasExif = true;
        parseExifTiff(toDataView(entry.bytes), 10, result);
      }
    } else if (entry.kind === "webp-exif") {
      result.hasExif = true;
      parseExifTiff(
        toDataView(entry.bytes),
        hasBytesAt(entry.bytes, 0, EXIF_PREFIX) ? EXIF_PREFIX.length : 0,
        result,
      );
    } else if (
      entry.kind === "webp-iccp" ||
      (entry.bytes.length >= 18 && hasBytesAt(entry.bytes, 4, ICC_PREFIX))
    ) {
      // JPEG APP2 (with ICC_PROFILE\0 header) or WebP ICCP chunk
      result.hasIccProfile = true;
      result.colorSpace = "ICC profile embedded";
    }
  }
  return result;
}
function parseExifTiff(view: DataView, tiffStart: number, out: ImageMetadata) {
  const header = parseTiffHeader(view, tiffStart);
  if (!header) return;
  const { isLittleEndian, ifdStart } = header;
  let exifSubIfdOffset: number | undefined;
  const tagCount = view.getUint16(ifdStart, isLittleEndian);
  for (let i = 0; i < tagCount; i++) {
    const entryOffset = ifdStart + 2 + i * 12;
    if (entryOffset + 12 > view.byteLength) break;
    const tagId = view.getUint16(entryOffset, isLittleEndian);
    const type = view.getUint16(entryOffset + 2, isLittleEndian);
    const count = view.getUint32(entryOffset + 4, isLittleEndian);
    if (tagId === 0x0112 && type === 3 && count >= 1) {
      out.orientation = view.getUint16(entryOffset + 8, isLittleEndian);
    } else if (tagId === 0x010f && type === 2) {
      out.make = readAscii(view, tiffStart, entryOffset, count, isLittleEndian);
    } else if (tagId === 0x0110 && type === 2) {
      out.model = readAscii(
        view,
        tiffStart,
        entryOffset,
        count,
        isLittleEndian,
      );
    } else if (tagId === 0x0132 && type === 2) {
      out.dateTime = readAscii(
        view,
        tiffStart,
        entryOffset,
        count,
        isLittleEndian,
      );
    } else if (tagId === 0x8769 && (type === 3 || type === 4)) {
      exifSubIfdOffset =
        type === 3
          ? view.getUint16(entryOffset + 8, isLittleEndian)
          : view.getUint32(entryOffset + 8, isLittleEndian);
    }
  }
  // If dateTime not in IFD0, check Exif Sub-IFD for DateTimeOriginal (0x9003) or DateTimeDigitized (0x9004)
  if (exifSubIfdOffset) {
    const subIfdStart = tiffStart + exifSubIfdOffset;
    if (subIfdStart + 2 <= view.byteLength) {
      const subTagCount = view.getUint16(subIfdStart, isLittleEndian);
      for (let i = 0; i < subTagCount; i++) {
        const entryOffset = subIfdStart + 2 + i * 12;
        if (entryOffset + 12 > view.byteLength) break;
        const tagId = view.getUint16(entryOffset, isLittleEndian);
        const type = view.getUint16(entryOffset + 2, isLittleEndian);
        const count = view.getUint32(entryOffset + 4, isLittleEndian);
        if (
          (tagId === 0x9003 || tagId === 0x9004) &&
          type === 2 &&
          !out.dateTime
        ) {
          out.dateTime = readAscii(
            view,
            tiffStart,
            entryOffset,
            count,
            isLittleEndian,
          );
        }
      }
    }
  }
}
function readAscii(
  view: DataView,
  tiffStart: number,
  entryOffset: number,
  count: number,
  isLittleEndian: boolean,
): string {
  if (count === 0) return "";
  let start: number;
  let maxLen: number;
  if (count <= 4) {
    start = entryOffset + 8;
    maxLen = Math.min(count, view.byteLength - start);
  } else {
    const offsetVal = view.getUint32(entryOffset + 8, isLittleEndian);
    start = tiffStart + offsetVal;
    if (start < tiffStart || start >= view.byteLength) return "";
    maxLen = Math.min(count, view.byteLength - start);
  }
  if (maxLen <= 0) return "";
  const slice = new Uint8Array(view.buffer, view.byteOffset + start, maxLen);
  const nul = slice.indexOf(0);
  return ASCII_DECODER.decode(
    nul === -1 ? slice : slice.subarray(0, nul),
  ).trim();
}
