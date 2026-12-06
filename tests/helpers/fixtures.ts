import { serializeChunks } from "../../src/webp";
export function buildExifTiff(options: {
  littleEndian?: boolean;
  orientation?: number;
  subIfdDateTime?: string;
  subIfdPointerType?: 3 | 4;
  extraPaddingBytes?: number;
} = {}): Uint8Array {
  const {
    littleEndian = true,
    orientation = 1,
    subIfdDateTime,
    subIfdPointerType = 4,
    extraPaddingBytes = 0,
  } = options;
  const ifd0Tags = subIfdDateTime ? 2 : 1;
  const ifd0Size = 2 + ifd0Tags * 12 + 4;
  const subIfdStart = 8 + ifd0Size;
  const subIfdSize = subIfdDateTime ? 2 + 12 + 4 : 0;
  const dateBytes = subIfdDateTime
    ? new TextEncoder().encode(`${subIfdDateTime}\0`)
    : new Uint8Array(0);
  const dateValueOffset = subIfdStart + subIfdSize;
  const baseLength = subIfdDateTime
    ? dateValueOffset + dateBytes.length
    : 8 + ifd0Size;
  const tiff = new Uint8Array(baseLength + extraPaddingBytes);
  const view = new DataView(tiff.buffer);
  // TIFF header: II/MM + 42 + IFD0 offset (8)
  view.setUint16(0, littleEndian ? 0x4949 : 0x4d4d, false);
  view.setUint16(2, 0x002a, littleEndian);
  view.setUint32(4, 8, littleEndian);
  // IFD0
  view.setUint16(8, ifd0Tags, littleEndian);
  // Tag 0x0112: Orientation (SHORT = 3, Count = 1)
  view.setUint16(10, 0x0112, littleEndian);
  view.setUint16(12, 3, littleEndian);
  view.setUint32(14, 1, littleEndian);
  view.setUint16(18, orientation, littleEndian);
  if (subIfdDateTime) {
    // Tag 0x8769: Exif Sub-IFD pointer
    view.setUint16(22, 0x8769, littleEndian);
    view.setUint16(24, subIfdPointerType, littleEndian);
    view.setUint32(26, 1, littleEndian);
    if (subIfdPointerType === 3) {
      view.setUint16(30, subIfdStart, littleEndian);
    } else {
      view.setUint32(30, subIfdStart, littleEndian);
    }
    // Exif Sub-IFD: DateTimeOriginal (0x9003, ASCII = 2)
    view.setUint16(subIfdStart, 1, littleEndian);
    view.setUint16(subIfdStart + 2, 0x9003, littleEndian);
    view.setUint16(subIfdStart + 4, 2, littleEndian);
    view.setUint32(subIfdStart + 6, dateBytes.length, littleEndian);
    view.setUint32(subIfdStart + 10, dateValueOffset, littleEndian);
    tiff.set(dateBytes, dateValueOffset);
  }
  return tiff;
}
export function buildApp1(tiff: Uint8Array): Uint8Array {
  const segLen = 2 + 6 + tiff.length;
  const app1 = new Uint8Array(2 + segLen);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1[2] = (segLen >> 8) & 0xff;
  app1[3] = segLen & 0xff;
  app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
  app1.set(tiff, 10);
  return app1;
}
export function buildSimpleJpeg(segments: Uint8Array[] = []): Uint8Array {
  const totalLen = 2 + segments.reduce((sum, s) => sum + s.length, 0) + 2;
  const out = new Uint8Array(totalLen);
  out[0] = 0xff;
  out[1] = 0xd8; // SOI
  let pos = 2;
  for (const seg of segments) {
    out.set(seg, pos);
    pos += seg.length;
  }
  out[pos] = 0xff;
  out[pos + 1] = 0xd9; // EOI
  return out;
}
export function buildSimpleVp8Webp(
  width: number,
  height: number,
  payloadBytes = 10,
): Uint8Array {
  const vp8Payload = new Uint8Array(Math.max(10, payloadBytes));
  vp8Payload[3] = 0x9d;
  vp8Payload[4] = 0x01;
  vp8Payload[5] = 0x2a;
  vp8Payload[6] = width & 0xff;
  vp8Payload[7] = (width >> 8) & 0x3f;
  vp8Payload[8] = height & 0xff;
  vp8Payload[9] = (height >> 8) & 0x3f;
  return serializeChunks([{ fourCC: "VP8 ", data: vp8Payload }]);
}
export function buildSyntheticIcc(description: string): Uint8Array {
  // Minimal valid ICC v2 profile with 'acsp', 'RGB ', and a 'desc' tag
  const descBytes = new TextEncoder().encode(`${description}\0`);
  const descTagOffset = 144;
  const descTagSize = 12 + descBytes.length;
  const icc = new Uint8Array(descTagOffset + descTagSize);
  const view = new DataView(icc.buffer);
  view.setUint32(0, icc.length, false);
  icc.set([0x52, 0x47, 0x42, 0x20], 16); // 'RGB '
  icc.set([0x58, 0x59, 0x5a, 0x20], 20); // 'XYZ '
  icc.set([0x61, 0x63, 0x73, 0x70], 36); // 'acsp'
  view.setUint32(128, 1, false); // tag count
  icc.set([0x64, 0x65, 0x73, 0x63], 132); // 'desc'
  view.setUint32(136, descTagOffset, false);
  view.setUint32(140, descTagSize, false);
  icc.set([0x64, 0x65, 0x73, 0x63], descTagOffset); // type 'desc'
  view.setUint32(descTagOffset + 8, descBytes.length, false);
  icc.set(descBytes, descTagOffset + 12);
  return icc;
}
export function buildApp2Icc(icc: Uint8Array): Uint8Array {
  const prefix = [
    0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00,
  ];
  const segLen = 2 + prefix.length + 2 + icc.length;
  const app2 = new Uint8Array(2 + segLen);
  app2[0] = 0xff;
  app2[1] = 0xe2;
  app2[2] = (segLen >> 8) & 0xff;
  app2[3] = segLen & 0xff;
  app2.set(prefix, 4);
  app2[4 + prefix.length] = 1;
  app2[4 + prefix.length + 1] = 1;
  app2.set(icc, 4 + prefix.length + 2);
  return app2;
}