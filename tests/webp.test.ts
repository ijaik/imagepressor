import { describe, expect, test } from "bun:test";
import { extractMetadataSegments, getImageMetadata } from "../src/jpeg";
import {
  insertWebPExif,
  normalizeExif,
  parseChunks,
  serializeChunks,
  spliceWebpMetadata,
} from "../src/webp";
import {
  buildApp1,
  buildExifTiff,
  buildSimpleVp8Webp,
} from "./helpers/fixtures";
describe("WebP EXIF Muxer", () => {
  test("normalizeExif strips APP1 prefix and verifies TIFF header", () => {
    const raw = buildApp1(buildExifTiff({ orientation: 1 }));
    const normalized = normalizeExif(raw);
    expect(normalized[0]).toBe(0x49);
    expect(normalized[1]).toBe(0x49);
    expect(normalized[2]).toBe(0x2a);
    expect(normalized[3]).toBe(0x00);
  });
  test("insertWebPExif upgrades simple VP8 WebP to Extended VP8X with EXIF", async () => {
    const webp = buildSimpleVp8Webp(1920, 1080);
    const rawExif = buildApp1(buildExifTiff({ orientation: 1 }));
    const result = insertWebPExif(webp, rawExif);
    const chunks = parseChunks(result);
    expect(chunks.length).toBe(3);
    expect(chunks[0].fourCC).toBe("VP8X");
    expect(chunks[1].fourCC).toBe("VP8 ");
    expect(chunks[2].fourCC).toBe("EXIF");
    expect(chunks[0].data[0] & 0x08).toBe(0x08);
    const blob = new Blob([result.buffer as ArrayBuffer], {
      type: "image/webp",
    });
    const meta = await getImageMetadata(blob);
    expect(meta.hasExif).toBe(true);
    expect(meta.orientation).toBe(1);
  });
  test("insertWebPExif preserves canvas dimensions and alpha on animated VP8X WebP", () => {
    const vp8x = new Uint8Array(10);
    vp8x[0] = 0x12; // ALPHA + ANIMATION flags
    // Width = 1280 (stored as 1279 = 0x04ff), Height = 720 (stored as 719 = 0x02cf)
    vp8x[4] = 0xff;
    vp8x[5] = 0x04;
    vp8x[6] = 0x00;
    vp8x[7] = 0xcf;
    vp8x[8] = 0x02;
    vp8x[9] = 0x00;
    const animatedWebp = serializeChunks([
      { fourCC: "VP8X", data: vp8x },
      { fourCC: "ANIM", data: new Uint8Array(6) },
      { fourCC: "ANMF", data: new Uint8Array(24) },
    ]);
    const result = insertWebPExif(
      animatedWebp,
      buildExifTiff({ orientation: 1 }),
    );
    const chunks = parseChunks(result);
    const newVp8x = chunks.find((c) => c.fourCC === "VP8X");
    expect(newVp8x).toBeDefined();
    const width =
      1 + (newVp8x!.data[4] | (newVp8x!.data[5] << 8) | (newVp8x!.data[6] << 16));
    const height =
      1 + (newVp8x!.data[7] | (newVp8x!.data[8] << 8) | (newVp8x!.data[9] << 16));
    expect(width).toBe(1280);
    expect(height).toBe(720);
    expect(newVp8x!.data[0] & 0x10).toBe(0x10); // ALPHA preserved
    expect(newVp8x!.data[0] & 0x02).toBe(0x02); // ANIM preserved
    expect(newVp8x!.data[0] & 0x08).toBe(0x08); // EXIF added
  });
  test("insertWebPExif handles odd-length EXIF payloads with RIFF padding", () => {
    const webp = buildSimpleVp8Webp(800, 600);
    const oddTiff = buildExifTiff({ orientation: 1, extraPaddingBytes: 1 });
    const result = insertWebPExif(webp, oddTiff);
    const chunks = parseChunks(result);
    const exifChunk = chunks.find((c) => c.fourCC === "EXIF");
    expect(exifChunk).toBeDefined();
    expect(exifChunk?.data.length).toBe(oddTiff.length);
    expect(result.length % 2).toBe(0);
  });
  test("insertWebPExif replaces existing EXIF chunk rather than duplicating", () => {
    const webp = buildSimpleVp8Webp(640, 480);
    const exif1 = buildApp1(buildExifTiff({ orientation: 1 }));
    const exif2 = buildExifTiff({ orientation: 1 });
    const step1 = insertWebPExif(webp, exif1);
    const step2 = insertWebPExif(step1, exif2);
    const chunks = parseChunks(step2);
    expect(chunks.filter((c) => c.fourCC === "EXIF").length).toBe(1);
  });
  test("throws error on invalid WebP or empty EXIF", () => {
    const invalidWebp = new Uint8Array([0x00, 0x01, 0x02]);
    expect(() =>
      insertWebPExif(invalidWebp, buildExifTiff({ orientation: 1 })),
    ).toThrow();
  });
  test("compressImage short-circuits on WebP 100% quality without size ceiling", async () => {
    const { compressImage } = await import("../src/index");
    const dummyWebpBlob = new Blob([new Uint8Array(2000)], {
      type: "image/webp",
    });
    const result = await compressImage(dummyWebpBlob, {
      quality: 1,
      mimeType: "image/webp",
    });
    expect(result).toBe(dummyWebpBlob);
  });
  test("compressImage detects WebP input and preserves it without expansion", async () => {
    const { compressImage } = await import("../src/index");
    const dummyWebpBlob = new Blob([new Uint8Array(2000)], {
      type: "image/webp",
    });
    const result = await compressImage(dummyWebpBlob, {
      quality: 1,
    });
    expect(result).toBe(dummyWebpBlob);
  });
  test("getImageMetadata and extractMetadataSegments parse EXIF beyond 256KB WebP pixel frame", async () => {
    const baseWebp = buildSimpleVp8Webp(1920, 1080, 300 * 1024);
    const fullWebp = insertWebPExif(
      baseWebp,
      buildApp1(buildExifTiff({ orientation: 1 })),
    );
    expect(fullWebp.length).toBeGreaterThan(300 * 1024);
    const blob = new Blob([fullWebp.buffer as ArrayBuffer], {
      type: "image/webp",
    });
    const meta = await getImageMetadata(blob);
    expect(meta.hasExif).toBe(true);
    expect(meta.orientation).toBe(1);
    const segments = await extractMetadataSegments(blob);
    expect(segments.length).toBe(1);
    expect(segments[0][0]).toBe(0xff);
    expect(segments[0][1]).toBe(0xe1);
  });
  test("oversized (>64 KB) WebP EXIF does not overflow APP1 length in extractMetadataSegments", async () => {
    const bigExifTiff = buildExifTiff({
      orientation: 6,
      extraPaddingBytes: 70_000,
    });
    const webpWithBigExif = insertWebPExif(
      buildSimpleVp8Webp(100, 100),
      bigExifTiff,
    );
    const blob = new Blob([webpWithBigExif.buffer as ArrayBuffer], {
      type: "image/webp",
    });
    const segments = await extractMetadataSegments(blob);
    expect(segments.length).toBe(0);
    const meta = await getImageMetadata(blob);
    expect(meta.hasExif).toBe(true);
    expect(meta.orientation).toBe(6);
  });
  test("spliceWebpMetadata keeps EXIF when XMP APP1 and MPF APP2 follow it", async () => {
    const baseWebp = buildSimpleVp8Webp(640, 480);
    const exifSeg = buildApp1(buildExifTiff({ orientation: 1 }));
    const xmpSeg = new Uint8Array(40);
    xmpSeg[0] = 0xff;
    xmpSeg[1] = 0xe1;
    xmpSeg[2] = 0x00;
    xmpSeg[3] = 38;
    xmpSeg.set(new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0"), 4);
    const mpfSeg = new Uint8Array(24);
    mpfSeg[0] = 0xff;
    mpfSeg[1] = 0xe2;
    mpfSeg[2] = 0x00;
    mpfSeg[3] = 22;
    mpfSeg.set([0x4d, 0x50, 0x46, 0x00], 4);
    const out = await spliceWebpMetadata(
      new Blob([baseWebp.buffer as ArrayBuffer], { type: "image/webp" }),
      [exifSeg, xmpSeg, mpfSeg],
      640,
      480,
    );
    const chunks = parseChunks(new Uint8Array(await out.arrayBuffer()));
    expect(chunks.some((c) => c.fourCC === "EXIF")).toBe(true);
    expect(chunks.some((c) => c.fourCC === "ICCP")).toBe(false);
  });
  test("large (>64 KB) ICC profile splits cleanly into JPEG APP2 chunks and merges back into WebP", async () => {
    const bigIcc = new Uint8Array(70_000);
    for (let i = 0; i < bigIcc.length; i++) bigIcc[i] = i & 0xff;
    const webpWithBigIcc = insertWebPExif(
      buildSimpleVp8Webp(100, 100),
      undefined,
      bigIcc,
    );
    const app2Segments = await extractMetadataSegments(
      new Blob([webpWithBigIcc.buffer as ArrayBuffer], { type: "image/webp" }),
    );
    expect(app2Segments.length).toBe(2);
    expect(app2Segments[0][16]).toBe(1);
    expect(app2Segments[0][17]).toBe(2);
    expect(app2Segments[1][16]).toBe(2);
    const roundTripped = await spliceWebpMetadata(
      new Blob([buildSimpleVp8Webp(100, 100).buffer as ArrayBuffer], {
        type: "image/webp",
      }),
      app2Segments,
      100,
      100,
    );
    const iccp = parseChunks(
      new Uint8Array(await roundTripped.arrayBuffer()),
    ).find((c) => c.fourCC === "ICCP");
    expect(iccp?.data).toEqual(bigIcc);
  });
});