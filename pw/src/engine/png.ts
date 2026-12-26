import { ObxError } from "../runtime/deadline";

export interface PngImage {
  width: number;
  height: number;
  data: Uint8Array; // RGBA, length = width * height * 4
}

const PNG_SIG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_DIMENSION = 16_384;
const MAX_PIXELS = 32_000_000;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function readU32(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeU32(buf: Uint8Array, offset: number, value: number) {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

async function zlibInflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as unknown as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([data as unknown as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream("deflate"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function decodePng(bytes: Uint8Array): Promise<PngImage> {
  if (bytes.length < 33) {
    throw new ObxError("UNSUPPORTED_MEDIA", "Invalid PNG: file too small");
  }
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new ObxError("UNSUPPORTED_MEDIA", "Invalid PNG signature");
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let hasIhdr = false;
  const idatParts: Uint8Array[] = [];
  let totalIdat = 0;

  let pos = 8;
  while (pos + 12 <= bytes.length) {
    const length = readU32(bytes, pos);
    const typeOffset = pos + 4;
    const dataOffset = pos + 8;
    const crcOffset = dataOffset + length;
    if (crcOffset + 4 > bytes.length) {
      throw new ObxError("UNSUPPORTED_MEDIA", "Truncated PNG chunk");
    }
    const type = String.fromCharCode(
      bytes[typeOffset],
      bytes[typeOffset + 1],
      bytes[typeOffset + 2],
      bytes[typeOffset + 3],
    );
    const expectedCrc = readU32(bytes, crcOffset);
    const actualCrc = crc32(bytes.subarray(typeOffset, crcOffset));
    if (expectedCrc !== actualCrc) {
      throw new ObxError("UNSUPPORTED_MEDIA", `PNG CRC mismatch in ${type}`);
    }
    const chunk = bytes.subarray(dataOffset, crcOffset);
    pos = crcOffset + 4;

    if (type === "IHDR") {
      if (length !== 13)
        throw new ObxError("UNSUPPORTED_MEDIA", "Invalid PNG IHDR chunk");
      width = readU32(chunk, 0);
      height = readU32(chunk, 4);
      bitDepth = chunk[8];
      colorType = chunk[9];
      const compression = chunk[10];
      const filter = chunk[11];
      interlace = chunk[12];
      if (
        width <= 0 ||
        height <= 0 ||
        width > MAX_DIMENSION ||
        height > MAX_DIMENSION ||
        width * height > MAX_PIXELS
      ) {
        throw new ObxError("UNSUPPORTED_MEDIA", "PNG dimensions out of bounds");
      }
      if (
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        throw new ObxError(
          "UNSUPPORTED_MEDIA",
          `Unsupported PNG format (depth=${bitDepth}, color=${colorType}, interlace=${interlace})`,
        );
      }
      hasIhdr = true;
    } else if (type === "IDAT") {
      idatParts.push(chunk);
      totalIdat += chunk.length;
    } else if (type === "IEND") {
      break;
    }
  }

  if (!hasIhdr || !idatParts.length) {
    throw new ObxError("UNSUPPORTED_MEDIA", "Incomplete PNG image");
  }

  const compressed = new Uint8Array(totalIdat);
  let offset = 0;
  for (const part of idatParts) {
    compressed.set(part, offset);
    offset += part.length;
  }

  const raw = await zlibInflate(compressed);
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) {
    throw new ObxError("UNSUPPORTED_MEDIA", "Truncated PNG scanlines");
  }

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const val = raw[srcRow + x];
      const a = x >= bpp ? recon[dstRow + x - bpp] : 0;
      const b = y > 0 ? recon[prevRow + x] : 0;
      const c = y > 0 && x >= bpp ? recon[prevRow + x - bpp] : 0;
      let out = val;
      switch (filter) {
        case 0:
          out = val;
          break;
        case 1:
          out = (val + a) & 0xff;
          break;
        case 2:
          out = (val + b) & 0xff;
          break;
        case 3:
          out = (val + ((a + b) >>> 1)) & 0xff;
          break;
        case 4:
          out = (val + paeth(a, b, c)) & 0xff;
          break;
        default:
          throw new ObxError(
            "UNSUPPORTED_MEDIA",
            `Unknown PNG filter ${filter}`,
          );
      }
      recon[dstRow + x] = out;
    }
  }

  if (bpp === 4) {
    return { width, height, data: recon };
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, data: rgba };
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  chunk.set(data, 8);
  const crc = crc32(chunk.subarray(4, 8 + data.length));
  writeU32(chunk, 8 + data.length, crc);
  return chunk;
}

export async function encodePng(image: PngImage): Promise<Uint8Array> {
  const { width, height, data } = image;
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // Filter type 0 (None)
    raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  const compressed = await zlibDeflate(raw);

  const ihdr = new Uint8Array(13);
  writeU32(ihdr, 0, width);
  writeU32(ihdr, 4, height);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const ihdrChunk = makeChunk("IHDR", ihdr);
  const idatChunk = makeChunk("IDAT", compressed);
  const iendChunk = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(
    PNG_SIG.length + ihdrChunk.length + idatChunk.length + iendChunk.length,
  );
  let pos = 0;
  out.set(PNG_SIG, pos);
  pos += PNG_SIG.length;
  out.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  out.set(idatChunk, pos);
  pos += idatChunk.length;
  out.set(iendChunk, pos);
  return out;
}
