import {
  type CanvasColorSpace,
  type CompressionSession,
  createMainThreadEncoder,
  type EncodedFrame,
} from "./canvas";
import type { CompressionResult } from "./types";
import { abortReason, assertNotAborted } from "./utils";
const WORKER_SCRIPT = `
let cachedBitmap = null;
function computeTargetSize(width, height, maxWidth, maxHeight) {
  if (typeof maxWidth === "number" && Number.isFinite(maxWidth) && maxWidth > 0 && width > maxWidth) {
    height = Math.max(1, Math.round((height * maxWidth) / width));
    width = Math.max(1, Math.round(maxWidth));
  }
  if (typeof maxHeight === "number" && Number.isFinite(maxHeight) && maxHeight > 0 && height > maxHeight) {
    width = Math.max(1, Math.round((width * maxHeight) / height));
    height = Math.max(1, Math.round(maxHeight));
  }
  return { width, height };
}
self.onmessage = async (e) => {
  const data = e.data;
  if (data.type === "dispose") {
    cachedBitmap?.close();
    cachedBitmap = null;
    self.close();
    return;
  }
  const { id, blob, maxWidth, maxHeight, quality, mimeType, colorSpace } = data;
  try {
    if (blob) {
      cachedBitmap?.close();
      cachedBitmap = await createImageBitmap(blob);
    }
    if (!cachedBitmap) throw new Error("Missing image bitmap in worker");
    const { width, height } = computeTargetSize(
      cachedBitmap.width,
      cachedBitmap.height,
      maxWidth,
      maxHeight,
    );
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext(
      "2d",
      colorSpace === "display-p3" ? { colorSpace: "display-p3" } : undefined,
    );
    if (!ctx) throw new Error("OffscreenCanvas 2D context unavailable");
    const actualColorSpace =
      typeof ctx.getContextAttributes === "function"
        ? ctx.getContextAttributes()?.colorSpace
        : undefined;
    ctx.drawImage(cachedBitmap, 0, 0, width, height);
    const outputBlob = await canvas.convertToBlob({ type: mimeType, quality });
    self.postMessage({
      id,
      success: true,
      blob: outputBlob,
      width,
      height,
      colorSpace: actualColorSpace,
    });
  } catch (err) {
    self.postMessage({
      id,
      success: false,
      error: err?.message || String(err),
    });
  }
};
`;
const blockedWorkerCtors = new WeakSet<typeof Worker>();
/**
 * Creates a single-worker encoding session that keeps the worker and decoded
 * `ImageBitmap` alive across `maxSizeMB` retries, falling back transparently
 * to main-thread execution if `blob:` workers are unavailable or CSP-blocked.
 */
export function createWorkerEncoder(
  blob: Blob,
  colorSpace?: CanvasColorSpace,
): CompressionSession {
  if (
    typeof Worker === "undefined" ||
    typeof OffscreenCanvas === "undefined" ||
    blockedWorkerCtors.has(Worker)
  ) {
    return createMainThreadEncoder(blob, colorSpace);
  }
  let fallback: CompressionSession | null = null;
  let activeWorker: Worker | null = null;
  let workerBlobUrl: string | null = null;
  let blobSent = false;
  let nextId = 0;
  function teardownWorker() {
    if (activeWorker) {
      activeWorker.terminate();
      activeWorker = null;
    }
    if (workerBlobUrl) {
      URL.revokeObjectURL(workerBlobUrl);
      workerBlobUrl = null;
    }
  }
  function switchToFallback(): CompressionSession {
    teardownWorker();
    if (!fallback) fallback = createMainThreadEncoder(blob, colorSpace);
    return fallback;
  }
  function ensureWorker(): Worker | null {
    if (activeWorker) return activeWorker;
    try {
      const workerBlob = new Blob([WORKER_SCRIPT], {
        type: "application/javascript",
      });
      workerBlobUrl = URL.createObjectURL(workerBlob);
      activeWorker = new Worker(workerBlobUrl);
      return activeWorker;
    } catch {
      blockedWorkerCtors.add(Worker);
      return null;
    }
  }
  return {
    async encode(maxWidth, maxHeight, quality, mimeType, signal) {
      assertNotAborted(signal);
      if (fallback) {
        return fallback.encode(maxWidth, maxHeight, quality, mimeType, signal);
      }
      const worker = ensureWorker();
      if (!worker) {
        return switchToFallback().encode(
          maxWidth,
          maxHeight,
          quality,
          mimeType,
          signal,
        );
      }
      const id = ++nextId;
      const sendBlob = !blobSent;
      blobSent = true;
      return new Promise<EncodedFrame>((resolve, reject) => {
        let settled = false;
        const cleanupListeners = () => {
          worker.removeEventListener("message", onMessage);
          worker.removeEventListener("error", onError);
          signal?.removeEventListener("abort", onAbort);
        };
        const onAbort = () => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          teardownWorker();
          reject(abortReason(signal));
        };
        const onMessage = (e: MessageEvent) => {
          if (settled || e.data?.id !== id) return;
          settled = true;
          cleanupListeners();
          if (e.data.success) {
            resolve({
              blob: e.data.blob,
              width: e.data.width,
              height: e.data.height,
              colorSpace: e.data.colorSpace,
            });
          } else {
            reject(new Error(e.data.error || "Worker compression failed"));
          }
        };
        const onError = (err: ErrorEvent) => {
          if (settled) return;
          settled = true;
          cleanupListeners();
          // CSP `worker-src` blocks `blob:` workers asynchronously with an empty error message;
          // remember the failure so retries and subsequent files avoid repeating CSP violations.
          if (!err.message) {
            blockedWorkerCtors.add(Worker);
            switchToFallback()
              .encode(maxWidth, maxHeight, quality, mimeType, signal)
              .then(resolve, reject);
            return;
          }
          teardownWorker();
          reject(new Error(err.message || "Worker execution failed"));
        };
        if (signal) {
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        worker.addEventListener("message", onMessage);
        worker.addEventListener("error", onError);
        worker.postMessage({
          type: "encode",
          id,
          blob: sendBlob ? blob : undefined,
          maxWidth,
          maxHeight,
          quality,
          mimeType,
          colorSpace,
        });
      });
    },
    dispose() {
      if (fallback) {
        fallback.dispose();
        fallback = null;
      }
      if (activeWorker) {
        try {
          activeWorker.postMessage({ type: "dispose" });
        } catch {
          /* worker may already be terminated */
        }
      }
      teardownWorker();
    },
  };
}
/**
 * Runs image compression off the main thread in a Web Worker using createImageBitmap + OffscreenCanvas.
 * If Web Workers or OffscreenCanvas are blocked or unavailable, automatically falls back to main-thread processing.
 */
export async function compressWithWorker(
  blob: Blob,
  maxWidth: number | undefined,
  maxHeight: number | undefined,
  quality: number,
  mimeType: string,
  signal?: AbortSignal,
): Promise<CompressionResult> {
  const encoder = createWorkerEncoder(blob);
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