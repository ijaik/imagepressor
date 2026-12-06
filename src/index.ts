import {
  createMainThreadEncoder,
  type EncodedFrame,
} from "./canvas";
import {
  buildJpegMetadataSegments,
  detectIccColorSpace,
  type ExtractedMetadata,
  extractImageMetadata,
  type IccColorSpaceKind,
  spliceMetadataIntoBlob,
} from "./jpeg";
import type { CompressOptions } from "./types";
import {
  assertNotAborted,
  detectImageContainer,
  detectInputMime,
  resolveDefaultMime,
} from "./utils";
import { insertWebPExif } from "./webp";
import { createWorkerEncoder } from "./worker";
export { compressWithMainThread } from "./canvas";
export {
  extractMetadataSegments,
  getImageMetadata,
  normalizeExifOrientation,
  spliceMetadataIntoBlob,
} from "./jpeg";
export { detectInputMime } from "./utils";
export { insertWebPExif, spliceWebpMetadata } from "./webp";
export { compressWithWorker } from "./worker";
export type {
  CompressOptions,
  CompressionResult,
  ImageMetadata,
} from "./types";
const STAGES = {
  extract: { progress: 10, stage: "Extracting metadata" },
  compress: { progress: 30, stage: "Compressing pixels" },
  optimize: { progress: 65, stage: "Optimizing file size" },
  preserve: { progress: 85, stage: "Preserving metadata" },
  complete: { progress: 100, stage: "Complete" },
} as const;
type StageName = keyof typeof STAGES;
/**
 * Short-circuit for quality 1.0 with no size ceiling and no resize request on
 * same-format compression:
 * - WebP: avoids canvas lossless mode (VP8L) inflating photographic file sizes.
 * - JPEG: avoids pointless re-compression generation loss.
 */
function fullQualityOriginal(
  fileOrBlob: File | Blob,
  mimeType: CompressOptions["mimeType"],
  onProgress: CompressOptions["onProgress"],
): File | Blob | null {
  if (mimeType === "image/webp") {
    onProgress?.(
      100,
      "Completed (original image preserved to prevent WebP 100% inflation)",
    );
    return fileOrBlob;
  }
  if (mimeType === "image/jpeg") {
    onProgress?.(
      100,
      "Completed (original image preserved to prevent JPEG re-compression)",
    );
    return fileOrBlob;
  }
  return null;
}
function shouldAttachIcc(
  iccKind: IccColorSpaceKind | undefined,
  canvasColorSpace: EncodedFrame["colorSpace"],
): boolean {
  // Never stamp wide-gamut / non-RGB ICC profiles onto sRGB-clamped canvas pixels.
  if (iccKind === "other") return false;
  if (iccKind === "display-p3" && canvasColorSpace === "srgb") return false;
  return true;
}
/**
 * Compresses an image file or blob client-side.
 * Runs off the main thread in a Web Worker by default, preserving EXIF metadata and ICC color profiles for JPEGs & WebP.
 */
export async function compressImage(
  fileOrBlob: File | Blob,
  options: CompressOptions = {},
): Promise<File | Blob> {
  // If neither rendering path's capabilities are available (Node.js / SSR, and
  // some Bun/Deno builds), pass the input through unchanged. `self` is not used
  // as the test because Bun and Deno also define it.
  const canUseOffscreen =
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap !== "undefined";
  const canUseDomCanvas =
    typeof document !== "undefined" && typeof Image !== "undefined";
  if (!canUseOffscreen && !canUseDomCanvas) return fileOrBlob;
  const {
    maxSizeMB = Number.POSITIVE_INFINITY,
    maxWidth: rawMaxWidth,
    maxHeight: rawMaxHeight,
    quality: rawQuality = 0.85,
    mimeType: requestedMime,
    preserveMetadata = true,
    useWebWorker = true,
    strict,
    signal,
    onProgress,
  } = options;
  const report = (stage: StageName) =>
    onProgress?.(STAGES[stage].progress, STAGES[stage].stage);
  assertNotAborted(signal);
  const inputMime = detectInputMime(fileOrBlob);
  let container: "jpeg" | "webp" | null | undefined;
  const resolveInputMime = async () => {
    if (inputMime) return inputMime;
    container ??= await detectImageContainer(fileOrBlob);
    return container ? (`image/${container}` as const) : undefined;
  };
  const resolvedInputMime = await resolveInputMime();
  const mimeType = requestedMime ?? resolveDefaultMime(resolvedInputMime);
  const quality = Number.isFinite(rawQuality)
    ? Math.min(1, Math.max(0, rawQuality))
    : 0.85;
  const maxWidth =
    rawMaxWidth !== undefined &&
    Number.isFinite(rawMaxWidth) &&
    rawMaxWidth > 0
      ? rawMaxWidth
      : undefined;
  const maxHeight =
    rawMaxHeight !== undefined &&
    Number.isFinite(rawMaxHeight) &&
    rawMaxHeight > 0
      ? rawMaxHeight
      : undefined;
  const hasResize = Boolean(maxWidth || maxHeight);
  const maxSizeBytes = maxSizeMB * 1024 * 1024;
  const hasCeiling =
    options.maxSizeMB !== undefined &&
    Number.isFinite(maxSizeBytes) &&
    maxSizeBytes > 0;
  if (
    quality >= 1 &&
    !hasCeiling &&
    !hasResize &&
    resolvedInputMime === mimeType
  ) {
    const original = fullQualityOriginal(fileOrBlob, mimeType, onProgress);
    if (original) return original;
  }
  // Only skip if a finite size ceiling was given, file is already under it, and quality is 1 without resizing
  if (
    hasCeiling &&
    fileOrBlob.size <= maxSizeBytes &&
    !hasResize &&
    resolvedInputMime === mimeType &&
    quality >= 1
  ) {
    report("complete");
    return fileOrBlob;
  }
  report("extract");
  // 1. Extract metadata if the bytes are a JPEG or WebP container
  let metadata: ExtractedMetadata | undefined;
  if (preserveMetadata && container !== null) {
    try {
      metadata = await extractImageMetadata(fileOrBlob);
    } catch {
      // Continue even if metadata extraction fails
    }
  }
  assertNotAborted(signal);
  const iccKind = metadata?.iccProfile
    ? detectIccColorSpace(metadata.iccProfile)
    : undefined;
  const canvasColorSpace = iccKind === "display-p3" ? "display-p3" : undefined;
  report("compress");
  // 2. Perform compression pass (single Worker or Main-Thread session reused across retries)
  const encoder = useWebWorker
    ? createWorkerEncoder(fileOrBlob, canvasColorSpace)
    : createMainThreadEncoder(fileOrBlob, canvasColorSpace);
  let result: EncodedFrame;
  try {
    result = await encoder.encode(
      maxWidth,
      maxHeight,
      quality,
      mimeType,
      signal,
    );
    // 3. Adaptive retries from the original decoded source if output still exceeds maxSizeBytes
    if (hasCeiling && result.blob.size > maxSizeBytes) {
      let smallest = result;
      let attemptQuality = quality;
      for (
        let attempt = 0;
        attempt < 3 && result.blob.size > maxSizeBytes;
        attempt++
      ) {
        const scaleRatio = Math.min(
          0.85,
          Math.sqrt(maxSizeBytes / result.blob.size) * 0.95,
        );
        const nextW = Math.max(1, Math.round(result.width * scaleRatio));
        const nextH = Math.max(1, Math.round(result.height * scaleRatio));
        // Safari/WebKit falls back to lossless PNG on WebP requests and ignores quality;
        // stop early if dimensions can no longer shrink.
        if (
          result.blob.type === "image/png" &&
          nextW === result.width &&
          nextH === result.height
        ) {
          break;
        }
        report("optimize");
        attemptQuality = Math.min(
          attemptQuality,
          Math.max(0.4, attemptQuality * 0.8),
        );
        result = await encoder.encode(
          nextW,
          nextH,
          attemptQuality,
          mimeType,
          signal,
        );
        if (result.blob.size < smallest.blob.size) smallest = result;
      }
      result = smallest;
    }
  } finally {
    encoder.dispose();
  }
  assertNotAborted(signal);
  report("preserve");
  // 4. Splice original EXIF & ICC metadata into the actual encoded output format.
  // Metadata is best-effort: a corrupt segment must never fail the compression.
  let finalBlob = result.blob;
  const actualOutMime = finalBlob.type || mimeType;
  const hasMetadataToInject = Boolean(
    metadata &&
    (metadata.exifTiff ||
      metadata.iccProfile ||
      metadata.extraJpegSegments.length > 0),
  );
  if (metadata && hasMetadataToInject) {
    const includeIcc = shouldAttachIcc(iccKind, result.colorSpace);
    try {
      if (actualOutMime === "image/jpeg") {
        const segments = buildJpegMetadataSegments(metadata, includeIcc);
        if (segments.length > 0) {
          finalBlob = await spliceMetadataIntoBlob(finalBlob, segments);
        }
      } else if (actualOutMime === "image/webp") {
        const icc = includeIcc ? metadata.iccProfile : undefined;
        if (metadata.exifTiff || icc) {
          const webpBytes = new Uint8Array(await finalBlob.arrayBuffer());
          const resultBytes = insertWebPExif(
            webpBytes,
            metadata.exifTiff,
            icc,
            result.width,
            result.height,
          );
          finalBlob = new Blob([resultBytes.buffer as ArrayBuffer], {
            type: "image/webp",
          });
        }
      }
    } catch (err) {
      console.warn(
        "[imagepressor] Warning: Could not preserve metadata on the compressed image; returning pixels without metadata.",
        err,
      );
    }
  }
  // 5. Anti-expansion guard: If output ended up larger than original and no dimension resizing was requested:
  // - When same format: ALWAYS return original to prevent re-compression size inflation.
  // - When converting format (e.g. WebP -> JPEG): return original if strict mode is active.
  // When a size ceiling was requested, return the smallest attempt instead: the
  // caller asked for a target, so silently substituting the larger original would
  // defeat the request.
  const isSameFormat =
    resolvedInputMime === actualOutMime || resolvedInputMime === mimeType;
  const shouldPreventExpansion = strict !== undefined ? strict : isSameFormat;
  if (
    finalBlob.size >= fileOrBlob.size &&
    shouldPreventExpansion &&
    !hasResize &&
    !hasCeiling
  ) {
    report("complete");
    return fileOrBlob;
  }
  report("complete");
  // 6. If input was a File, preserve name and lastModified
  if (fileOrBlob instanceof File) {
    const outMime = finalBlob.type || mimeType;
    const ext =
      outMime === "image/webp"
        ? "webp"
        : outMime === "image/png"
          ? "png"
          : "jpg";
    const baseName = fileOrBlob.name.replace(/\.[^/.]+$/, "") || "photo";
    return new File([finalBlob], `${baseName}.${ext}`, {
      type: outMime,
      lastModified: fileOrBlob.lastModified,
    });
  }
  return finalBlob;
}
export default compressImage;