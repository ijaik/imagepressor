import { afterEach, describe, expect, test } from "bun:test";
import {
  getImageMetadata,
  normalizeExifOrientation,
  spliceMetadataIntoBlob,
} from "../src/jpeg";
import { computeTargetSize } from "../src/utils";
import { spliceWebpMetadata } from "../src/webp";
describe("imagepressor - JPEG & WebP metadata engine", () => {
  test("normalizeExifOrientation resets Orientation tag to 1 in Little-Endian (II) EXIF", () => {
    // Construct synthetic APP1 segment with Little-Endian EXIF header
    const buffer = new Uint8Array(40);
    buffer[0] = 0xff;
    buffer[1] = 0xe1;
    buffer[2] = 0x00;
    buffer[3] = 38;
    buffer[4] = 0x45;
    buffer[5] = 0x78;
    buffer[6] = 0x69;
    buffer[7] = 0x66;
    buffer[8] = 0x00;
    buffer[9] = 0x00;
    // TIFF header: 'II' (0x4949), 42 (0x002A), offset to IFD0 = 8
    buffer[10] = 0x49;
    buffer[11] = 0x49;
    buffer[12] = 0x2a;
    buffer[13] = 0x00;
    buffer[14] = 0x08;
    buffer[15] = 0x00;
    buffer[16] = 0x00;
    buffer[17] = 0x00;
    // IFD0 at 10 + 8 = 18. Tag count = 1
    buffer[18] = 0x01;
    buffer[19] = 0x00;
    // Entry 1 at offset 20: Tag 0x0112 (Orientation), Type 3 (SHORT), Count 1, Value = 6 (Rotated 90 CW)
    buffer[20] = 0x12;
    buffer[21] = 0x01;
    buffer[22] = 0x03;
    buffer[23] = 0x00;
    buffer[24] = 0x01;
    buffer[25] = 0x00;
    buffer[26] = 0x00;
    buffer[27] = 0x00;
    buffer[28] = 0x06;
    buffer[29] = 0x00;
    const modified = normalizeExifOrientation(buffer);
    expect(modified).toBe(true);
    expect(buffer[28]).toBe(0x01);
    expect(buffer[29]).toBe(0x00);
  });
  test("getImageMetadata detects EXIF and orientation from JPEG", async () => {
    const segment = new Uint8Array(42);
    segment[0] = 0xff;
    segment[1] = 0xd8; // SOI
    segment[2] = 0xff;
    segment[3] = 0xe1; // APP1
    segment[4] = 0x00;
    segment[5] = 38;
    segment[6] = 0x45;
    segment[7] = 0x78;
    segment[8] = 0x69;
    segment[9] = 0x66;
    segment[10] = 0x00;
    segment[11] = 0x00;
    segment[12] = 0x49;
    segment[13] = 0x49;
    segment[14] = 0x2a;
    segment[15] = 0x00;
    segment[16] = 0x08;
    segment[17] = 0x00;
    segment[18] = 0x00;
    segment[19] = 0x00;
    segment[20] = 0x01;
    segment[21] = 0x00;
    segment[22] = 0x12;
    segment[23] = 0x01;
    segment[24] = 0x03;
    segment[25] = 0x00;
    segment[26] = 0x01;
    segment[27] = 0x00;
    segment[28] = 0x00;
    segment[29] = 0x00;
    segment[30] = 0x03;
    segment[31] = 0x00;
    const blob = new Blob([segment], { type: "image/jpeg" });
    const meta = await getImageMetadata(blob);
    expect(meta.hasExif).toBe(true);
    expect(meta.orientation).toBe(3);
  });
  test("spliceWebpMetadata injects EXIF chunk into WebP and getImageMetadata reads it", async () => {
    // Synthetic simple WebP: RIFF (4) + size (4) + WEBP (4) + VP8  (4) + size (4) + payload (4) = 24 bytes
    const simpleWebpBytes = new Uint8Array(24);
    simpleWebpBytes.set([0x52, 0x49, 0x46, 0x46]); // 'RIFF'
    new DataView(simpleWebpBytes.buffer).setUint32(4, 16, true); // size = 16
    simpleWebpBytes.set([0x57, 0x45, 0x42, 0x50], 8); // 'WEBP'
    simpleWebpBytes.set([0x56, 0x50, 0x38, 0x20], 12); // 'VP8 '
    new DataView(simpleWebpBytes.buffer).setUint32(16, 4, true); // chunk size = 4
    simpleWebpBytes.set([0x01, 0x02, 0x03, 0x04], 20); // payload
    const webpBlob = new Blob([simpleWebpBytes], { type: "image/webp" });
    // Synthetic APP1 segment
    const app1 = new Uint8Array(40);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1[2] = 0x00;
    app1[3] = 38;
    app1[4] = 0x45;
    app1[5] = 0x78;
    app1[6] = 0x69;
    app1[7] = 0x66;
    app1[8] = 0x00;
    app1[9] = 0x00;
    app1[10] = 0x49;
    app1[11] = 0x49;
    app1[12] = 0x2a;
    app1[13] = 0x00;
    app1[14] = 0x08;
    app1[15] = 0x00;
    app1[16] = 0x00;
    app1[17] = 0x00;
    app1[18] = 0x01;
    app1[19] = 0x00;
    app1[20] = 0x12;
    app1[21] = 0x01;
    app1[22] = 0x03;
    app1[23] = 0x00;
    app1[24] = 0x01;
    app1[25] = 0x00;
    app1[26] = 0x00;
    app1[27] = 0x00;
    app1[28] = 0x01; // Orientation = 1
    app1[29] = 0x00;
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
  test("getImageMetadata ignores non-ICC APP2 (MPF) and spliceMetadataIntoBlob handles short JFIF headers", async () => {
    const mpfPayload = [0x4d, 0x50, 0x46, 0x00, 1, 2, 3, 4]; // MPF\0 + bytes
    const len = 2 + mpfPayload.length;
    const jpeg = new Uint8Array(4 + len);
    jpeg.set([0xff, 0xd8, 0xff, 0xe2, (len >> 8) & 0xff, len & 0xff]);
    jpeg.set(mpfPayload, 6);
    const meta = await getImageMetadata(
      new Blob([jpeg], { type: "image/jpeg" }),
    );
    expect(meta.hasIccProfile).toBe(false);
    const shortJpeg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0])], {
      type: "image/jpeg",
    });
    const out = await spliceMetadataIntoBlob(shortJpeg, [
      new Uint8Array([0xff, 0xe1, 0, 4, 0, 0]),
    ]);
    expect(out.size).toBeGreaterThan(shortJpeg.size);
  });
  test("computeTargetSize clamps thin aspect ratios to at least 1 px", () => {
    expect(computeTargetSize(4000, 10, 100)).toEqual({ width: 100, height: 1 });
  });
});
describe("compressImage pipeline with OffscreenCanvas stubs", () => {
  const g = globalThis as Record<string, unknown>;
  const origOffscreen = g.OffscreenCanvas;
  const origBitmap = g.createImageBitmap;
  afterEach(() => {
    g.OffscreenCanvas = origOffscreen;
    g.createImageBitmap = origBitmap;
  });
  function stubCanvas(
    encode: (opts: {
      width: number;
      height: number;
      type: string;
      quality: number;
    }) => Blob,
    dims = { width: 600, height: 400 },
  ) {
    const calls: Array<{
      blobSize: number;
      width: number;
      height: number;
      quality: number;
      type: string;
    }> = [];
    g.createImageBitmap = async (blob: Blob) => ({
      width: dims.width,
      height: dims.height,
      blobSize: blob.size,
      close() {},
    });
    g.OffscreenCanvas = class {
      width: number;
      height: number;
      lastInputSize = 0;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return {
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
        });
        return encode({
          width: this.width,
          height: this.height,
          type: opts.type,
          quality: opts.quality,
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
  test("maxSizeMB retries from original source, lowers quality below 0.65, and scales below 800 px", async () => {
    const { compressImage } = await import("../src/index");
    const calls = stubCanvas(
      ({ width, quality, type }) =>
        new Blob([new Uint8Array(Math.round(width * quality * 10))], { type }),
      { width: 600, height: 400 },
    );
    const input = new Blob([new Uint8Array(5000)], { type: "image/jpeg" });
    const out = await compressImage(input, {
      quality: 0.5,
      maxSizeMB: 1000 / (1024 * 1024),
      useWebWorker: false,
      preserveMetadata: false,
    });
    expect(calls.length).toBeGreaterThan(1);
    expect(calls[1].blobSize).toBe(5000);
    expect(calls[1].width).toBeLessThan(600);
    expect(calls[1].quality).toBeLessThan(0.5);
    expect(out.size).toBeLessThanOrEqual(1000);
  });
  test("quality 1 short-circuits without invoking canvas and AbortSignal rejects", async () => {
    const { compressImage } = await import("../src/index");
    const calls = stubCanvas(
      ({ type }) => new Blob([new Uint8Array(10)], { type }),
    );
    const input = new Blob([new Uint8Array(500)], { type: "image/jpeg" });
    expect(
      await compressImage(input, { quality: 1, useWebWorker: false }),
    ).toBe(input);
    expect(calls.length).toBe(0);
    const controller = new AbortController();
    controller.abort();
    expect(
      compressImage(input, { signal: controller.signal, useWebWorker: false }),
    ).rejects.toThrow();
  });
});
