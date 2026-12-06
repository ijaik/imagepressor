export type InputMime = "image/jpeg" | "image/webp" | "image/png";
export const EXIF_PREFIX = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00] as const;
export const ICC_PREFIX = [
  0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
] as const;
export function hasBytesAt(
  bytes: Uint8Array,
  offset: number,
  prefix: readonly number[],
): boolean {
  if (bytes.length < offset + prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (bytes[offset + i] !== prefix[i]) return false;
  }
  return true;
}
export function toDataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
/**
 * Validates a TIFF header at `tiffStart`. When `requireIfd` is true (default),
 * also verifies the IFD0 offset points within the buffer.
 */
export function parseTiffHeader(
  view: DataView,
  tiffStart: number,
  requireIfd = true,
): { isLittleEndian: boolean; ifdStart: number } | null {
  if (tiffStart + 8 > view.byteLength) return null;
  const byteOrder = view.getUint16(tiffStart);
  const isLittleEndian = byteOrder === 0x4949;
  if (!isLittleEndian && byteOrder !== 0x4d4d) return null;
  if (view.getUint16(tiffStart + 2, isLittleEndian) !== 0x002a) return null;
  const firstIfdOffset = view.getUint32(tiffStart + 4, isLittleEndian);
  const ifdStart = tiffStart + firstIfdOffset;
  if (requireIfd && ifdStart + 2 > view.byteLength) return null;
  return { isLittleEndian, ifdStart };
}
export function resolveDefaultMime(
  inputMime?: string,
): "image/jpeg" | "image/webp" {
  return inputMime === "image/webp" || inputMime === "image/png"
    ? "image/webp"
    : "image/jpeg";
}
/**
 * Detects the input MIME type from the blob type, falling back to the file name.
 * This is the single rule used by the library and the demo.
 */
export function detectInputMime(
  fileOrBlob: File | Blob,
  fileName?: string,
): InputMime | undefined {
  const type = fileOrBlob.type;
  if (type === "image/jpeg" || type === "image/webp" || type === "image/png") {
    return type;
  }
  const name = fileName ?? (fileOrBlob instanceof File ? fileOrBlob.name : "");
  if (/\.(jpe?g)$/i.test(name)) return "image/jpeg";
  if (/\.webp$/i.test(name)) return "image/webp";
  if (/\.png$/i.test(name)) return "image/png";
  return undefined;
}
export function sniffImageContainer(view: DataView): "jpeg" | "webp" | null {
  if (view.byteLength >= 2 && view.getUint16(0) === 0xffd8) return "jpeg";
  if (
    view.byteLength >= 12 &&
    view.getUint32(0, false) === 0x52494646 &&
    view.getUint32(8, false) === 0x57454250
  ) {
    return "webp";
  }
  return null;
}
/**
 * Sniffs the first bytes of a blob to decide whether it is a JPEG or WebP
 * container. Returns null for anything else, so non-image blobs are never
 * walked or reported as "missing EXIF".
 */
export async function detectImageContainer(
  fileOrBlob: Blob,
): Promise<"jpeg" | "webp" | null> {
  if (fileOrBlob.size < 4) return null;
  const buffer = await fileOrBlob.slice(0, 12).arrayBuffer();
  return sniffImageContainer(new DataView(buffer));
}
/**
 * Proportional downscale that honours both positive maxWidth and maxHeight.
 * Shared by the OffscreenCanvas and HTMLCanvasElement paths.
 */
export function computeTargetSize(
  width: number,
  height: number,
  maxWidth?: number,
  maxHeight?: number,
): { width: number; height: number } {
  if (
    maxWidth !== undefined &&
    Number.isFinite(maxWidth) &&
    maxWidth > 0 &&
    width > maxWidth
  ) {
    height = Math.max(1, Math.round((height * maxWidth) / width));
    width = Math.max(1, Math.round(maxWidth));
  }
  if (
    maxHeight !== undefined &&
    Number.isFinite(maxHeight) &&
    maxHeight > 0 &&
    height > maxHeight
  ) {
    width = Math.max(1, Math.round((width * maxHeight) / height));
    height = Math.max(1, Math.round(maxHeight));
  }
  return { width, height };
}
/**
 * Throws the signal's abort reason when the signal has already been aborted.
 * `AbortSignal.throwIfAborted` is available in Chrome 100+, Firefox 97+,
 * Safari 15.4+, Bun 1.0+, and Deno 1.17+.
 */
export function assertNotAborted(signal?: AbortSignal): void {
  signal?.throwIfAborted();
}
export function abortReason(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("Compression aborted", "AbortError");
}
