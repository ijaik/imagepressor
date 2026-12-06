import type { CompressionResult } from "./types";
import { abortReason, assertNotAborted, computeTargetSize } from "./utils";
export type CanvasColorSpace = "srgb" | "display-p3";
export interface EncodedFrame extends CompressionResult {
  colorSpace?: CanvasColorSpace;
}
export interface CompressionSession {
  encode(
    maxWidth: number | undefined,
    maxHeight: number | undefined,
    quality: number,
    mimeType: string,
    signal?: AbortSignal,
  ): Promise<EncodedFrame>;
  dispose(): void;
}
function get2dContext(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  colorSpace?: CanvasColorSpace,
) {
  const options =
    colorSpace === "display-p3"
      ? ({ colorSpace: "display-p3" } as CanvasRenderingContext2DSettings)
      : undefined;
  const ctx = (
    canvas as {
      getContext: (
        id: "2d",
        opts?: CanvasRenderingContext2DSettings,
      ) => OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    }
  ).getContext("2d", options);
  if (!ctx) return null;
  const attrsOwner = ctx as unknown as {
    getContextAttributes?: () => { colorSpace?: string };
  };
  const actualColorSpace =
    typeof attrsOwner.getContextAttributes === "function"
      ? (attrsOwner.getContextAttributes().colorSpace as
          | CanvasColorSpace
          | undefined)
      : undefined;
  return { ctx, actualColorSpace };
}
function compressWithDomCanvas(
  blob: Blob,
  maxWidth: number | undefined,
  maxHeight: number | undefined,
  quality: number,
  mimeType: string,
  colorSpace: CanvasColorSpace | undefined,
  signal?: AbortSignal,
): Promise<EncodedFrame> {
  return new Promise((resolve, reject) => {
    if (typeof window === "undefined" || typeof document === "undefined") {
      resolve({ blob, width: 0, height: 0 });
      return;
    }
    const img = new Image();
    const url = URL.createObjectURL(blob);
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      reject(abortReason(signal));
    };
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      action();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    img.onload = () => {
      if (settled) return;
      URL.revokeObjectURL(url);
      const { width, height } = computeTargetSize(
        img.naturalWidth,
        img.naturalHeight,
        maxWidth,
        maxHeight,
      );
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const contextInfo = get2dContext(canvas, colorSpace);
      if (!contextInfo) {
        settle(() => reject(new Error("Canvas 2D context unavailable")));
        return;
      }
      contextInfo.ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (resBlob) => {
          if (signal?.aborted) {
            onAbort();
            return;
          }
          if (resBlob) {
            settle(() =>
              resolve({
                blob: resBlob,
                width,
                height,
                colorSpace: contextInfo.actualColorSpace,
              }),
            );
          } else {
            settle(() =>
              reject(new Error("Canvas compression failed to produce blob")),
            );
          }
        },
        mimeType,
        quality,
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      settle(() => reject(new Error("Failed to load image for compression")));
    };
    img.src = url;
  });
}
/**
 * Creates a reusable main-thread encoding session that decodes `ImageBitmap`
 * once across multiple `maxSizeMB` retry passes when `OffscreenCanvas` is available.
 */
export function createMainThreadEncoder(
  blob: Blob,
  colorSpace?: CanvasColorSpace,
): CompressionSession {
  const canUseOffscreen =
    typeof OffscreenCanvas !== "undefined" &&
    typeof createImageBitmap !== "undefined";
  if (!canUseOffscreen) {
    return {
      encode: (maxWidth, maxHeight, quality, mimeType, signal) =>
        compressWithDomCanvas(
          blob,
          maxWidth,
          maxHeight,
          quality,
          mimeType,
          colorSpace,
          signal,
        ),
      dispose: () => {},
    };
  }
  let bitmapPromise: Promise<ImageBitmap> | null = null;
  let disposed = false;
  return {
    async encode(maxWidth, maxHeight, quality, mimeType, signal) {
      assertNotAborted(signal);
      if (!bitmapPromise) bitmapPromise = createImageBitmap(blob);
      const bitmap = await bitmapPromise;
      if (disposed) {
        bitmap.close();
        throw abortReason(signal);
      }
      assertNotAborted(signal);
      const { width, height } = computeTargetSize(
        bitmap.width,
        bitmap.height,
        maxWidth,
        maxHeight,
      );
      const canvas = new OffscreenCanvas(width, height);
      const contextInfo = get2dContext(canvas, colorSpace);
      if (!contextInfo) {
        throw new Error("OffscreenCanvas 2D context unavailable");
      }
      contextInfo.ctx.drawImage(bitmap, 0, 0, width, height);
      const outputBlob = await canvas.convertToBlob({
        type: mimeType,
        quality,
      });
      assertNotAborted(signal);
      return {
        blob: outputBlob,
        width,
        height,
        colorSpace: contextInfo.actualColorSpace,
      };
    },
    dispose() {
      disposed = true;
      if (bitmapPromise) {
        bitmapPromise.then((bmp) => bmp.close()).catch(() => {});
        bitmapPromise = null;
      }
    },
  };
}
/**
 * Main-thread image compressor fallback.
 * Uses OffscreenCanvas if available, otherwise falls back to HTMLCanvasElement.
 */
export async function compressWithMainThread(
  blob: Blob,
  maxWidth: number | undefined,
  maxHeight: number | undefined,
  quality: number,
  mimeType: string,
  signal?: AbortSignal,
): Promise<CompressionResult> {
  const encoder = createMainThreadEncoder(blob);
  try {
    const { blob: outputBlob, width, height } = await encoder.encode(
      maxWidth,
      maxHeight,
      quality,
      mimeType,
      signal,
    );
    return { blob: outputBlob, width, height };
  } finally {
    encoder.dispose();
  }
}
