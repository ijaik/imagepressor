const RIFF_HEADER_SIZE = 12;
const VP8X_PAYLOAD_SIZE = 10;
const MAX_RIFF_SIZE = 0xffff_ffff;
export const EXIF_FLAG = 0x08;
export const ALPHA_FLAG = 0x10;
export const ICCP_FLAG = 0x20;
export const XMP_FLAG = 0x04;
export const ANIMATION_FLAG = 0x02;
/** Chunks that belong to the image data section, before EXIF/XMP. */
const IMAGE_CHUNKS = new Set(["VP8 ", "VP8L", "ALPH", "ANIM", "ANMF"]);
export interface WebPChunk {
  fourCC: string;
  data: Uint8Array;
}
function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset],
    bytes[offset + 1],
    bytes[offset + 2],
    bytes[offset + 3],
  );
}
function readU32(bytes: Uint8Array, offset: number): number {
  return new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getUint32(offset, true);
}
function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(
    offset,
    value,
    true,
  );
}
function readU24(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16);
}
function writeU24(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff;
  bytes[offset + 1] = (value >>> 8) & 0xff;
  bytes[offset + 2] = (value >>> 16) & 0xff;
}
export function parseChunks(bytes: Uint8Array): WebPChunk[] {
  if (bytes.length < RIFF_HEADER_SIZE)
    throw new Error("Invalid WebP: file is too small");
  if (readFourCC(bytes, 0) !== "RIFF" || readFourCC(bytes, 8) !== "WEBP")
    throw new Error("Invalid WebP: missing RIFF/WEBP header");
  const riffSize = readU32(bytes, 4);
  // Allow ±1 byte difference for trailing padding variations across browsers
  if (Math.abs(riffSize + 8 - bytes.length) > 1 && riffSize + 8 > bytes.length)
    throw new Error("Invalid WebP: RIFF size mismatch");
  const chunks: WebPChunk[] = [];
  let offset = RIFF_HEADER_SIZE;
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) break;
    const fourCC = readFourCC(bytes, offset);
    const chunkSize = readU32(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkSize;
    const paddedEnd = dataEnd + (chunkSize & 1);
    if (dataEnd > bytes.length) break;
    chunks.push({
      fourCC,
      data: bytes.subarray(dataStart, dataEnd),
    });
    offset = Math.min(paddedEnd, bytes.length);
  }
  return chunks;
}
export function getImageDimensions(
  chunks: WebPChunk[],
): { width: number; height: number; alpha: boolean } | null {
  // If VP8X is present, read dimensions from it
  const vp8x = chunks.find((c) => c.fourCC === "VP8X");
  if (vp8x && vp8x.data.length >= 10) {
    const width = 1 + readU24(vp8x.data, 4);
    const height = 1 + readU24(vp8x.data, 7);
    const alpha = (vp8x.data[0] & ALPHA_FLAG) !== 0;
    return { width, height, alpha };
  }
  const vp8 = chunks.find((chunk) => chunk.fourCC === "VP8 ");
  const vp8l = chunks.find((chunk) => chunk.fourCC === "VP8L");
  if (vp8) {
    const data = vp8.data;
    if (
      data.length >= 10 &&
      data[3] === 0x9d &&
      data[4] === 0x01 &&
      data[5] === 0x2a
    ) {
      const width = (data[6] | (data[7] << 8)) & 0x3fff;
      const height = (data[8] | (data[9] << 8)) & 0x3fff;
      if (width && height) return { width, height, alpha: false };
    }
  }
  if (vp8l) {
    const data = vp8l.data;
    if (data.length >= 5 && data[0] === 0x2f) {
      const bits = data[1] | (data[2] << 8) | (data[3] << 16) | (data[4] << 24);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >>> 14) & 0x3fff) + 1;
      const alpha = ((bits >>> 28) & 1) !== 0;
      return { width, height, alpha };
    }
  }
  return null;
}
/**
 * Creates a VP8X extended chunk preserving image features.
 */
export function createVP8X(
  chunks: WebPChunk[],
  exif: boolean,
  icc: boolean,
  fallbackWidth?: number,
  fallbackHeight?: number,
): WebPChunk {
  const dimensions = getImageDimensions(chunks);
  const width = dimensions?.width ?? fallbackWidth ?? 1;
  const height = dimensions?.height ?? fallbackHeight ?? 1;
  const alpha = dimensions?.alpha ?? false;
  let flags = 0;
  if (exif) flags |= EXIF_FLAG;
  if (icc || chunks.some((c) => c.fourCC === "ICCP")) flags |= ICCP_FLAG;
  if (alpha || chunks.some((c) => c.fourCC === "ALPH")) flags |= ALPHA_FLAG;
  if (chunks.some((c) => c.fourCC === "XMP ")) flags |= XMP_FLAG;
  if (chunks.some((c) => c.fourCC === "ANIM" || c.fourCC === "ANMF"))
    flags |= ANIMATION_FLAG;
  const data = new Uint8Array(VP8X_PAYLOAD_SIZE);
  data[0] = flags;
  writeU24(data, 4, Math.max(0, width - 1));
  writeU24(data, 7, Math.max(0, height - 1));
  return {
    fourCC: "VP8X",
    data,
  };
}
const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const ICC_PREFIX = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
];
function hasBytes(
  data: Uint8Array,
  offset: number,
  prefix: readonly number[],
): boolean {
  if (data.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++)
    if (data[offset + i] !== prefix[i]) return false;
  return true;
}
/**
 * Strips JPEG APP1 markers and "Exif\0\0" identifiers, ensuring the EXIF payload
 * begins directly with a valid TIFF header (II or MM) as required by the WebP specification.
 */
export function normalizeExif(exif: Uint8Array): Uint8Array {
  if (exif.length === 0) throw new Error("EXIF data cannot be empty");
  let data = exif;
  // If passed a full JPEG APP1 segment (0xFFE1 + 2 bytes length)
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xe1)
    data = data.subarray(4);
  const result = hasBytes(data, 0, EXIF_PREFIX) ? data.subarray(6) : data;
  if (result.length < 8) throw new Error("Invalid EXIF TIFF header");
  const littleEndian = result[0] === 0x49 && result[1] === 0x49;
  const bigEndian = result[0] === 0x4d && result[1] === 0x4d;
  if (!littleEndian && !bigEndian) throw new Error("Invalid EXIF byte order");
  const magic = littleEndian
    ? result[2] | (result[3] << 8)
    : (result[2] << 8) | result[3];
  if (magic !== 42) throw new Error("Invalid EXIF TIFF magic");
  return result;
}
/**
 * Strips JPEG APP2 markers and "ICC_PROFILE\0" headers to return raw ICC data.
 */
export function normalizeIcc(icc: Uint8Array): Uint8Array {
  let data = icc;
  // JPEG APP2 segment: marker (2) + length (2)
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xe2)
    data = data.subarray(4);
  // 'ICC_PROFILE\0' (12 bytes) + seq (1) + count (1) = 14 bytes
  if (data.length >= 14 && hasBytes(data, 0, ICC_PREFIX))
    return data.subarray(14);
  return data;
}
export function serializeChunks(chunks: WebPChunk[]): Uint8Array {
  let totalSize = RIFF_HEADER_SIZE;
  for (const chunk of chunks)
    totalSize += 8 + chunk.data.length + (chunk.data.length & 1);
  if (totalSize - 8 > MAX_RIFF_SIZE)
    throw new Error("WebP file exceeds RIFF size limit");
  const output = new Uint8Array(totalSize);
  output.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  writeU32(output, 4, totalSize - 8);
  output.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  let offset = RIFF_HEADER_SIZE;
  for (const chunk of chunks) {
    for (let i = 0; i < 4; i++) output[offset + i] = chunk.fourCC.charCodeAt(i);
    writeU32(output, offset + 4, chunk.data.length);
    output.set(chunk.data, offset + 8);
    offset += 8 + chunk.data.length;
    if (chunk.data.length & 1) {
      output[offset] = 0;
      offset++;
    }
  }
  return output;
}
/**
 * Attaches or replaces EXIF and ICC metadata in a WebP file without re-encoding pixels.
 */
export function insertWebPExif(
  webp: Uint8Array,
  rawExif?: Uint8Array,
  rawIcc?: Uint8Array,
  fallbackWidth?: number,
  fallbackHeight?: number,
): Uint8Array {
  if (!(webp instanceof Uint8Array))
    throw new TypeError("webp must be a Uint8Array");
  const exifData = rawExif ? normalizeExif(rawExif) : undefined;
  const iccData = rawIcc ? normalizeIcc(rawIcc) : undefined;
  const chunks = parseChunks(webp);
  const existingExif = chunks.find((c) => c.fourCC === "EXIF");
  const existingIcc = chunks.find((c) => c.fourCC === "ICCP");
  const exifChunk = exifData
    ? { fourCC: "EXIF", data: exifData }
    : existingExif;
  const iccChunk = iccData ? { fourCC: "ICCP", data: iccData } : existingIcc;
  const body = chunks.filter(
    (c) => c.fourCC !== "VP8X" && c.fourCC !== "EXIF" && c.fourCC !== "ICCP",
  );
  // RFC 9649 chunk order: VP8X, ICCP, image data, EXIF, XMP/unknown.
  const ordered: WebPChunk[] = [];
  if (iccChunk) ordered.push(iccChunk);
  ordered.push(...body.filter((c) => IMAGE_CHUNKS.has(c.fourCC)));
  if (exifChunk) ordered.push(exifChunk);
  ordered.push(...body.filter((c) => !IMAGE_CHUNKS.has(c.fourCC)));
  // All feature flags are derived from the final chunk list in one place,
  // so an existing VP8X can never keep stale bits.
  const vp8x = createVP8X(
    ordered,
    Boolean(exifChunk),
    Boolean(iccChunk),
    fallbackWidth,
    fallbackHeight,
  );
  return serializeChunks([vp8x, ...ordered]);
}
/**
 * Splices raw metadata segments (JPEG APP1/APP2) into a canvas-compressed WebP Blob.
 */
export async function spliceWebpMetadata(
  webpBlob: Blob,
  metadataSegments: Uint8Array[],
  width?: number,
  height?: number,
): Promise<Blob> {
  let rawExif: Uint8Array | undefined;
  const iccChunks: Uint8Array[] = [];
  for (const seg of metadataSegments) {
    if (
      !rawExif &&
      seg.length >= 14 &&
      seg[0] === 0xff &&
      seg[1] === 0xe1 &&
      hasBytes(seg, 4, EXIF_PREFIX)
    )
      rawExif = seg;
    else if (
      seg.length >= 18 &&
      seg[0] === 0xff &&
      seg[1] === 0xe2 &&
      hasBytes(seg, 4, ICC_PREFIX)
    )
      iccChunks.push(seg);
  }
  let rawIcc: Uint8Array | undefined;
  if (iccChunks.length === 1) rawIcc = iccChunks[0];
  else if (iccChunks.length > 1) {
    const ordered = iccChunks.toSorted((a, b) => a[16] - b[16]);
    const totalLen = ordered.reduce((sum, s) => sum + (s.length - 18), 0);
    const merged = new Uint8Array(totalLen);
    let pos = 0;
    for (const s of ordered) {
      merged.set(s.subarray(18), pos);
      pos += s.length - 18;
    }
    rawIcc = merged;
  }
  if (!rawExif && !rawIcc) return webpBlob;
  const webpBytes = new Uint8Array(await webpBlob.arrayBuffer());
  const resultBytes = insertWebPExif(webpBytes, rawExif, rawIcc, width, height);
  return new Blob([resultBytes.buffer as ArrayBuffer], {
    type: "image/webp",
  });
}
