import { afterEach, describe, expect, test } from "bun:test";
import {
  detectIccColorSpace,
  extractImageMetadata,
  getImageMetadata,
  normalizeExifOrientation,
  spliceMetadataIntoBlob,
} from "../src/jpeg";
import { computeTargetSize } from "../src/utils";
import {
  insertWebPExif as insertWebPExifForTest,
  spliceWebpMetadata,
} from "../src/webp";
import {
  buildApp1,
  buildApp2Icc,
  buildExifTiff,
  buildSimpleJpeg,
  buildSimpleVp8Webp,
  buildSyntheticIcc,
} from "./helpers/fixtures";
describe("imagepressor - JPEG & WebP metadata engine", () => {
  test("normalizeExifOrientation resets Orientation tag to 1 in Little-Endian (II) and Big-Endian (MM) EXIF", () => {
    const leApp1 = buildApp1(buildExifTiff({ littleEndian: true, orientation: 6 }));
    expect(normalizeExifOrientation(leApp1)).toBe(true);
    expect(leApp1[28]).toBe(0x01);
    expect(leApp1[29]).toBe(0x00);
    const beApp1 = buildApp1(buildExifTiff({ littleEndian: false, orientation: 8 }));
    expect(normalizeExifOrientation(beApp1)).toBe(true);
    expect(beApp1[28]).toBe(0x00);
    expect(beApp1[29]).toBe(0x01);
  });
  test("getImageMetadata detects EXIF, orientation, and Exif Sub-IFD DateTimeOriginal across II & MM (including SHORT pointer)", async () => {
    const leJpeg = buildSimpleJpeg([
      buildApp1(
        buildExifTiff({
          littleEndian: true,
          orientation: 3,
          subIfdDateTime: "2026:05:01 12:30:00",
        }),
      ),
    ]);
    const leMeta = await getImageMetadata(
      new Blob([leJpeg.buffer as ArrayBuffer], { type: "image/jpeg" }),
    );
    expect(leMeta.hasExif).toBe(true);
    expect(leMeta.orientation).toBe(3);
    expect(leMeta.dateTime).toBe("2026:05:01 12:30:00");
    // Big-Endian (MM) with SHORT (type 3) Sub-IFD pointer
    const beJpeg = buildSimpleJpeg([
      buildApp1(
        buildExifTiff({
          littleEndian: false,
          orientation: 6,
          subIfdDateTime: "2026:06:15 08:45:10",
          subIfdPointerType: 3,
        }),
      ),
    ]);
    const beMeta = await getImageMetadata(
      new Blob([beJpeg.buffer as ArrayBuffer], { type: "image/jpeg" }),
    );
    expect(beMeta.hasExif).toBe(true);
    expect(beMeta.orientation).toBe(6);
    expect(beMeta.dateTime).toBe("2026:06:15 08:45:10");
  });
  test("spliceWebpMetadata injects EXIF chunk into WebP and getImageMetadata reads it", async () => {
    const webpBlob = new Blob([buildSimpleVp8Webp(800, 600).buffer as ArrayBuffer], {
      type: "image/webp",
    });
    const app1 = buildApp1(buildExifTiff({ orientation: 1 }));
    const splicedWebp = await spliceWebpMetadata(webpBlob, [app1], 800, 600);
    expect(splicedWebp.type).toBe("image/webp");
    const meta = await getImageMetadata(splicedWebp);
    expect(meta.hasExif).toBe(true);
    expect(meta.orientation).toBe(1);
  });
  test("compressImage short-circuits on JPEG 100% quality without size ceiling in SSR", async () => {
    const { compressImage } = await import("../src/index");
    const dummyBlob = new Blob([new Uint8Array(1000)], { type: "image/jpeg" });
    const result = await compressImage(dummyBlob, {
      quality: 1,
      mimeType: "image/jpeg",
    });
    expect(result).toBe(dummyBlob);
  });
  test("getImageMetadata terminates cleanly on WebP chunk sizes >= 2^31", async () => {
    const badWebp = new Uint8Array(24);
    badWebp.set([0x52, 0x49, 0x46, 0x46]); // RIFF
    new DataView(badWebp.buffer).setUint32(4, 16, true);
    badWebp.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
    badWebp.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
    new DataView(badWebp.buffer).setUint32(16, 0xfffffff8, true);
    const meta = await getImageMetadata(
      new Blob([badWebp], { type: "image/webp" }),
    );
    expect(meta.hasExif).toBe(false);
    expect(meta.hasIccProfile).toBe(false);
  });
  test("getImageMetadata ignores non-ICC APP2 (MPF) and spliceMetadataIntoBlob guards invalid JFIF lengths", async () => {
    const mpfPayload = [0x4d, 0x50, 0x46, 0x00, 1, 2, 3, 4];
    const len = 2 + mpfPayload.length;
    const jpeg = new Uint8Array(4 + len);
    jpeg.set([0xff, 0xd8, 0xff, 0xe2, (len >> 8) & 0xff, len & 0xff]);
    jpeg.set(mpfPayload, 6);
    const meta = await getImageMetadata(
      new Blob([jpeg], { type: "image/jpeg" }),
    );
    expect(meta.hasIccProfile).toBe(false);
    const shortJpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0])], {
      type: "image/jpeg",
    });
    const out = await spliceMetadataIntoBlob(shortJpeg, [
      new Uint8Array([0xff, 0xe1, 0, 4, 0, 0]),
    ]);
    expect(out.size).toBeGreaterThan(shortJpeg.size);
    const bytes = new Uint8Array(await out.arrayBuffer());
    expect(bytes[0]).toBe(0xff);
    expect(bytes[1]).toBe(0xd8);
    expect(bytes[2]).toBe(0xff);
    expect(bytes[3]).toBe(0xe1);
  });
  test("spliceMetadataIntoBlob replaces browser-emitted APP2 ICC instead of duplicating it", async () => {
    const browserIcc = buildSyntheticIcc("Display P3");
    const originalIcc = buildSyntheticIcc("Display P3");
    const browserJpeg = buildSimpleJpeg([buildApp2Icc(browserIcc)]);
    const out = await spliceMetadataIntoBlob(
      new Blob([browserJpeg.buffer as ArrayBuffer], { type: "image/jpeg" }),
      [buildApp2Icc(originalIcc)],
    );
    const outBytes = new Uint8Array(await out.arrayBuffer());
    // Count 0xFFE2 markers in the spliced JPEG
    let app2Count = 0;
    for (let i = 0; i < outBytes.length - 1; i++) {
      if (outBytes[i] === 0xff && outBytes[i + 1] === 0xe2) app2Count++;
    }
    expect(app2Count).toBe(1);
  });
  test("detectIccColorSpace classifies Display P3, sRGB, AdobeRGB, and synthetic profiles", () => {
    expect(detectIccColorSpace(buildSyntheticIcc("Display P3"))).toBe(
      "display-p3",
    );
    expect(detectIccColorSpace(buildSyntheticIcc("sRGB IEC61966-2.1"))).toBe(
      "srgb",
    );
    expect(detectIccColorSpace(buildSyntheticIcc("Adobe RGB (1998)"))).toBe(
      "other",
    );
    expect(detectIccColorSpace(new Uint8Array(200))).toBe("unknown");
  });
  test("computeTargetSize clamps thin aspect ratios and ignores non-positive bounds", () => {
    expect(computeTargetSize(4000, 10, 100)).toEqual({ width: 100, height: 1 });
    expect(computeTargetSize(800, 600, -100, 0)).toEqual({
      width: 800,
      height: 600,
    });
    expect(computeTargetSize(800, 600, Number.NaN, undefined)).toEqual({
      width: 800,
      height: 600,
    });
  });
});
describe("compressImage pipeline with OffscreenCanvas & Worker stubs", () => {
  const g = globalThis as Record<string, unknown>;
  const origOffscreen = g.OffscreenCanvas;
  const origBitmap = g.createImageBitmap;
  const origWorker = g.Worker;
  afterEach(() => {
    g.OffscreenCanvas = origOffscreen;
    g.createImageBitmap = origBitmap;
    g.Worker = origWorker;
  });
  function stubCanvas(
    encode: (opts: {
      width: number;
      height: number;
      type: string;
      quality: number;
      requestedColorSpace?: string;
    }) => Blob,
    options: {
      dims?: { width: number; height: number };
      grantedColorSpace?: "srgb" | "display-p3";
      onBitmapCreate?: () => void;
      onBitmapClose?: () => void;
      beforeBitmapResolve?: () => void;
    } = {},
  ) {
    const dims = options.dims ?? { width: 600, height: 400 };
    const calls: Array<{
      blobSize: number;
      width: number;
      height: number;
      quality: number;
      type: string;
      requestedColorSpace?: string;
    }> = [];
    g.createImageBitmap = async (blob: Blob) => {
      options.onBitmapCreate?.();
      options.beforeBitmapResolve?.();
      return {
        width: dims.width,
        height: dims.height,
        blobSize: blob.size,
        close() {
          options.onBitmapClose?.();
        },
      };
    };
    g.OffscreenCanvas = class {
      width: number;
      height: number;
      lastInputSize = 0;
      requestedColorSpace?: string;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext(_id: string, ctxOpts?: { colorSpace?: string }) {
        this.requestedColorSpace = ctxOpts?.colorSpace;
        const granted =
          options.grantedColorSpace ??
          (ctxOpts?.colorSpace === "display-p3" ? "display-p3" : "srgb");
        return {
          getContextAttributes: () => ({ colorSpace: granted }),
          drawImage: (bmp: { blobSize: number }) => {
            this.lastInputSize = bmp.blobSize;
          },
        };
      }
      async convertToBlob(opts: { type: string; quality: number }) {
        calls.push({
          blobSize: this.lastInputSize,
          width: this.width,
          height: this.height,
          quality: opts.quality,
          type: opts.type,
          requestedColorSpace: this.requestedColorSpace,
        });
        return encode({
          width: this.width,
          height: this.height,
          type: opts.type,
          quality: opts.quality,
          requestedColorSpace: this.requestedColorSpace,
        });
      }
    };
    return calls;
  }
  test("converts AVIF to JPEG even when JPEG output is larger than input", async () => {
    const { compressImage } = await import("../src/index");
    stubCanvas(({ type }) => new Blob([new Uint8Array(500)], { type }));
    const avif = new File([new Uint8Array(100)], "photo.avif", {
      type: "image/avif",
    });
    const out = await compressImage(avif, {
      mimeType: "image/jpeg",
      useWebWorker: false,
    });
    expect(out.type).toBe("image/jpeg");
    expect((out as File).name).toBe("photo.jpg");
    expect(out.size).toBe(500);
  });
  test("strict mode and anti-expansion guard return original and still emit 100% progress", async () => {
    const { compressImage } = await import("../src/index");
    stubCanvas(({ type }) => new Blob([new Uint8Array(500)], { type }));
    const avif = new File([new Uint8Array(100)], "photo.avif", {
      type: "image/avif",
    });
    const stages: Array<[number, string]> = [];
    const out = await compressImage(avif, {
      mimeType: "image/jpeg",
      strict: true,
      useWebWorker: false,
      onProgress: (p, s) => stages.push([p, s]),
    });
    expect(out).toBe(avif);
    expect(stages.at(-1)?.[0]).toBe(100);
  });
  test("maxSizeMB retries decode bitmap once, lowers quality, and ignores non-positive maxSizeMB/dimensions", async () => {
    const { compressImage } = await import("../src/index");
    let created = 0;
    let closed = 0;
    const calls = stubCanvas(
      ({ width, quality, type }) =>
        new Blob([new Uint8Array(Math.round(width * quality * 10))], { type }),
      {
        dims: { width: 600, height: 400 },
        onBitmapCreate: () => created++,
        onBitmapClose: () => closed++,
      },
    );
    const input = new Blob([new Uint8Array(5000)], { type: "image/jpeg" });
    const out = await compressImage(input, {
      quality: 0.5,
      maxSizeMB: 1000 / (1024 * 1024),
      useWebWorker: false,
      preserveMetadata: false,
    });
    expect(calls.length).toBeGreaterThan(1);
    expect(created).toBe(1);
    expect(closed).toBe(1);
    expect(calls[1].blobSize).toBe(5000);
    expect(calls[1].width).toBeLessThan(600);
    expect(calls[1].quality).toBeLessThan(0.5);
    expect(out.size).toBeLessThanOrEqual(1000);
    // Invalid numeric inputs (maxSizeMB <= 0, NaN quality, negative maxWidth) must not produce NaN or 1px output
    const calls2 = stubCanvas(
      ({ type }) => new Blob([new Uint8Array(200)], { type }),
      { dims: { width: 600, height: 400 } },
    );
    const safeOut = await compressImage(input, {
      maxSizeMB: -1,
      maxWidth: -50,
      quality: Number.NaN,
      useWebWorker: false,
      preserveMetadata: false,
    });
    expect(calls2.length).toBe(1);
    expect(calls2[0].width).toBe(600);
    expect(calls2[0].quality).toBe(0.85);
    expect(safeOut.size).toBe(200);
  });
  test("quality 1 short-circuits same-format, converts cross-format, and AbortSignal preserves custom reason", async () => {
    const { compressImage } = await import("../src/index");
    const calls = stubCanvas(
      ({ type }) => new Blob([new Uint8Array(10)], { type }),
    );
    const jpegInput = new Blob([new Uint8Array(500)], { type: "image/jpeg" });
    expect(
      await compressImage(jpegInput, { quality: 1, useWebWorker: false }),
    ).toBe(jpegInput);
    expect(calls.length).toBe(0);
    // Cross-format conversion with quality: 1 must NOT silently return JPEG
    const converted = await compressImage(jpegInput, {
      quality: 1,
      mimeType: "image/webp",
      useWebWorker: false,
    });
    expect(converted.type).toBe("image/webp");
    expect(calls.length).toBe(1);
    // Pre-aborted signal with custom reason
    const controller = new AbortController();
    const customErr = new DOMException("Timed out", "TimeoutError");
    controller.abort(customErr);
    expect(
      compressImage(jpegInput, {
        signal: controller.signal,
        useWebWorker: false,
      })
    ).rejects.toBe(customErr);
    // Mid-flight abort during createImageBitmap closes bitmap and rejects with custom reason
    const midController = new AbortController();
    let midClosed = 0;
    stubCanvas(({ type }) => new Blob([new Uint8Array(10)], { type }), {
      beforeBitmapResolve: () => midController.abort("user-cancelled"),
      onBitmapClose: () => midClosed++,
    });
    expect(
      compressImage(jpegInput, {
        signal: midController.signal,
        useWebWorker: false,
        preserveMetadata: false,
      })
    ).rejects.toBe("user-cancelled");
    expect(midClosed).toBe(1);
  });
  test("handles Safari PNG fallback on image/webp requests without WebP splicing errors", async () => {
    const { compressImage } = await import("../src/index");
    const webpInput = new File(
      [buildSimpleVp8Webp(100, 100, 200).buffer as ArrayBuffer],
      "photo.webp",
      { type: "image/webp" },
    );
    const pngInput = new File([new Uint8Array(100)], "logo.png", {
      type: "image/png",
    });
    const warns: unknown[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warns.push(args);
    try {
      // Simulate Safari returning image/png when image/webp is requested
      stubCanvas(() => new Blob([new Uint8Array(250)], { type: "image/png" }));
      const res = await compressImage(pngInput, {
        mimeType: "image/webp",
        useWebWorker: false,
      });
      // PNG input -> PNG fallback is same actual format and larger (250 > 100), so original PNG is preserved
      expect(res).toBe(pngInput);
      expect(warns.length).toBe(0);
      // JPEG -> WebP requested, Safari returns smaller PNG -> returns .png File without warning
      const jpgInput = new File(
        [buildSimpleJpeg([buildApp1(buildExifTiff({ orientation: 1 }))]).buffer as ArrayBuffer],
        "camera.jpg",
        { type: "image/jpeg" },
      );
      stubCanvas(() => new Blob([new Uint8Array(40)], { type: "image/png" }));
      const converted = await compressImage(jpgInput, {
        mimeType: "image/webp",
        useWebWorker: false,
      });
      expect(converted.type).toBe("image/png");
      expect((converted as File).name).toBe("camera.png");
      expect(warns.length).toBe(0);
      // WebP input -> Safari returns huge PNG -> anti-expansion keeps original WebP
      stubCanvas(() => new Blob([new Uint8Array(500)], { type: "image/png" }));
      const webpOut = await compressImage(webpInput, { useWebWorker: false });
      expect(webpOut).toBe(webpInput);
      // WebP -> WebP preserves >64 KB EXIF directly without JPEG APP1 64 KB overflow
      const bigExifWebpBytes = insertWebPExifForTest(
        buildSimpleVp8Webp(100, 100, 300),
        buildExifTiff({ orientation: 6, extraPaddingBytes: 70_000 }),
      );
      const bigExifWebp = new File(
        [bigExifWebpBytes.buffer as ArrayBuffer],
        "big-exif.webp",
        { type: "image/webp" },
      );
      const compressedBaseWebp = buildSimpleVp8Webp(100, 100, 100);
      stubCanvas(
        ({ type }) =>
          new Blob([compressedBaseWebp.buffer as ArrayBuffer], { type }),
      );
      const bigExifOut = await compressImage(bigExifWebp, {
        mimeType: "image/webp",
        useWebWorker: false,
      });
      const bigExifMeta = await getImageMetadata(bigExifOut);
      expect(bigExifMeta.hasExif).toBe(true);
      expect(bigExifMeta.orientation).toBe(1);
    } finally {
      console.warn = origWarn;
    }
  });
  test("requests display-p3 canvas for P3 ICC and omits mismatched ICC when canvas clamps to sRGB", async () => {
    const { compressImage } = await import("../src/index");
    const p3Jpeg = buildSimpleJpeg([buildApp2Icc(buildSyntheticIcc("Display P3"))]);
    const p3Input = new Blob([p3Jpeg.buffer as ArrayBuffer], {
      type: "image/jpeg",
    });
    // 1. Canvas grants display-p3 -> ICC preserved
    const callsP3 = stubCanvas(
      ({ type }) => new Blob([buildSimpleJpeg().buffer as ArrayBuffer], { type }),
      { grantedColorSpace: "display-p3" },
    );
    const outP3 = await compressImage(p3Input, {
      mimeType: "image/jpeg",
      useWebWorker: false,
      strict: false,
    });
    expect(callsP3[0].requestedColorSpace).toBe("display-p3");
    expect((await getImageMetadata(outP3)).hasIccProfile).toBe(true);
    // 2. Canvas falls back to srgb -> Display P3 ICC must NOT be stamped onto sRGB pixels
    stubCanvas(
      ({ type }) => new Blob([buildSimpleJpeg().buffer as ArrayBuffer], { type }),
      { grantedColorSpace: "srgb" },
    );
    const outSrgbFallback = await compressImage(p3Input, {
      mimeType: "image/jpeg",
      useWebWorker: false,
      strict: false,
    });
    expect((await getImageMetadata(outSrgbFallback)).hasIccProfile).toBe(false);
    // 3. AdobeRGB profile -> never stamped onto sRGB canvas pixels
    const adobeJpeg = buildSimpleJpeg([
      buildApp2Icc(buildSyntheticIcc("Adobe RGB (1998)")),
    ]);
    stubCanvas(
      ({ type }) => new Blob([buildSimpleJpeg().buffer as ArrayBuffer], { type }),
      { grantedColorSpace: "srgb" },
    );
    const outAdobe = await compressImage(
      new Blob([adobeJpeg.buffer as ArrayBuffer], { type: "image/jpeg" }),
      { mimeType: "image/jpeg", useWebWorker: false, strict: false },
    );
    expect((await getImageMetadata(outAdobe)).hasIccProfile).toBe(false);
  });
  test("reuses one Worker across maxSizeMB retries and caches CSP-blocked Worker constructor", async () => {
    const { compressImage } = await import("../src/index");
    let workerSpawns = 0;
    const postedBlobs: boolean[] = [];
    class FakeWorker {
      listeners = new Map<string, Set<(e: unknown) => void>>();
      constructor(_url: string) {
        workerSpawns++;
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)?.add(fn);
      }
      removeEventListener(type: string, fn: (e: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      postMessage(msg: {
        type: string;
        id?: number;
        blob?: Blob;
        quality?: number;
        mimeType?: string;
      }) {
        if (msg.type === "dispose") return;
        postedBlobs.push(Boolean(msg.blob));
        const size = msg.quality && msg.quality < 0.7 ? 100 : 1200;
        queueMicrotask(() => {
          for (const fn of this.listeners.get("message") ?? []) {
            fn({
              data: {
                id: msg.id,
                success: true,
                blob: new Blob([new Uint8Array(size)], { type: msg.mimeType }),
                width: 400,
                height: 300,
              },
            });
          }
        });
      }
      terminate() {}
    }
    stubCanvas(({ type }) => new Blob([new Uint8Array(50)], { type }));
    g.Worker = FakeWorker;
    const input = new Blob([new Uint8Array(2000)], { type: "image/jpeg" });
    const res = await compressImage(input, {
      maxSizeMB: 500 / (1024 * 1024),
      preserveMetadata: false,
    });
    expect(workerSpawns).toBe(1);
    expect(postedBlobs).toEqual([true, false]);
    expect(res.size).toBe(100);
    // Simulate CSP blocking blob: workers asynchronously with empty error message
    let cspAttempts = 0;
    class CspBlockedWorker {
      listeners = new Map<string, Set<(e: unknown) => void>>();
      constructor(_url: string) {
        cspAttempts++;
      }
      addEventListener(type: string, fn: (e: unknown) => void) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)?.add(fn);
      }
      removeEventListener(type: string, fn: (e: unknown) => void) {
        this.listeners.get(type)?.delete(fn);
      }
      postMessage() {
        queueMicrotask(() => {
          for (const fn of this.listeners.get("error") ?? []) {
            fn({ message: "" });
          }
        });
      }
      terminate() {}
    }
    const fallbackCalls = stubCanvas(
      ({ type }) => new Blob([new Uint8Array(80)], { type }),
    );
    g.Worker = CspBlockedWorker;
    await compressImage(input, { preserveMetadata: false });
    await compressImage(input, { preserveMetadata: false });
    expect(cspAttempts).toBe(1);
    expect(fallbackCalls.length).toBe(2);
    // Sanity check extractImageMetadata returns normalized TIFF directly
    const extracted = await extractImageMetadata(
      new Blob([buildSimpleJpeg([buildApp1(buildExifTiff({ orientation: 6 }))]).buffer as ArrayBuffer]),
    );
    expect(extracted.exifTiff?.[0]).toBe(0x49);
  });
});