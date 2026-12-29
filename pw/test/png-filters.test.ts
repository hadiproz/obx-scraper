import { expect, test } from "bun:test";
import { decodePng } from "../src/engine/png";

// Fixed 3x5 RGBA8 vector: None, Sub, Up, Average, Paeth in row order.
// Three IDAT chunks split the zlib header after one byte and the stream at byte 24.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAAFCAYAAACAcVaiAAAAAUlEQVR4duaE5gAAABdJREFUnGNgNUmedPCDvF/tmttcjCpRE47dgAL24MN9AAAAJ0lEQVQmeTVdE2snz4DwuNQcZse0no1qmrobTMyt97GAZHTAIFUHAICRF+5yW1FAAAAAAElFTkSuQmCC",
  "base64",
);

test("RGBA8 PNG reconstructs all five row filters across split IDAT chunks", async () => {
  const image = await decodePng(png);
  expect([image.width, image.height]).toEqual([3, 5]);
  const pixels = Uint8Array.from({ length: 60 }, (_, index) => {
    const row = Math.floor(index / 12);
    return 5 + 31 * row + (47 + 7 * row) * (index % 12);
  });
  expect(image.data).toEqual(pixels);
});

test("RGBA8 PNG rejects a corrupt IDAT checksum", async () => {
  const corrupt = new Uint8Array(png);
  corrupt[42] ^= 1; // First IDAT CRC, leaving the compressed bytes intact.
  await expect(decodePng(corrupt)).rejects.toMatchObject({
    code: "UNSUPPORTED_MEDIA",
    message: "PNG CRC mismatch in IDAT",
  });
});
