import { decodePng, encodePng, type PngImage } from "../engine/png";

export interface AnnotationBox {
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AnnotateResult {
  bytes: Uint8Array;
  boxesDrawn: number;
  boxesSkipped: number;
}

// Compact 5x7 monochrome bitmap font for "@e0123456789".
const FONT: Record<string, readonly string[]> = {
  "@": [".###.", "#...#", "#.###", "#.#.#", "#.###", "#....", ".###."],
  e: [".....", ".....", ".###.", "#...#", "#####", "#....", ".###."],
  "0": [".###.", "#..##", "#.#.#", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "..##.", ".#...", "#....", "#####"],
  "3": [".###.", "#...#", "....#", "..##.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": [".###.", "#....", "####.", "#...#", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "#...#", ".###."],
};

function setPixel(
  img: PngImage,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
) {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const idx = (y * img.width + x) * 4;
  img.data[idx] = r;
  img.data[idx + 1] = g;
  img.data[idx + 2] = b;
  img.data[idx + 3] = 255;
}

function fillRect(
  img: PngImage,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width, Math.ceil(x + w));
  const y1 = Math.min(img.height, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      setPixel(img, px, py, r, g, b);
    }
  }
}

function strokeRect(
  img: PngImage,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  r: number,
  g: number,
  b: number,
) {
  fillRect(img, x, y, w, thickness, r, g, b);
  fillRect(img, x, y + h - thickness, w, thickness, r, g, b);
  fillRect(img, x, y, thickness, h, r, g, b);
  fillRect(img, x + w - thickness, y, thickness, h, r, g, b);
}

function drawLabel(img: PngImage, label: string, bx: number, by: number) {
  const chars = label.toLowerCase().split("");
  const glyphW = 5;
  const glyphH = 7;
  const gap = 1;
  const padX = 3;
  const padY = 2;
  const badgeW = chars.length * (glyphW + gap) - gap + padX * 2;
  const badgeH = glyphH + padY * 2;

  const x0 = Math.max(0, Math.min(img.width - badgeW, Math.round(bx)));
  const y0 = Math.max(0, Math.min(img.height - badgeH, Math.round(by)));

  fillRect(img, x0, y0, badgeW, badgeH, 225, 29, 72);

  let cx = x0 + padX;
  const cy = y0 + padY;
  for (const ch of chars) {
    const glyph = FONT[ch];
    if (glyph) {
      for (let row = 0; row < glyphH; row++) {
        const line = glyph[row];
        for (let col = 0; col < glyphW; col++) {
          if (line[col] === "#") {
            setPixel(img, cx + col, cy + row, 255, 255, 255);
          }
        }
      }
    }
    cx += glyphW + gap;
  }
}

export async function annotatePng(
  pngBytes: Uint8Array,
  boxes: readonly AnnotationBox[],
  viewport?: {
    width: number;
    height: number;
    scrollX?: number;
    scrollY?: number;
  } | null,
): Promise<AnnotateResult> {
  const img = await decodePng(pngBytes);
  // Standalone callers can still supply boxes directly in bitmap pixels.
  const scaleX = img.width / (viewport?.width ?? img.width);
  const scaleY = img.height / (viewport?.height ?? img.height);
  const { scrollX = 0, scrollY = 0 } = viewport ?? {};

  let boxesDrawn = 0;
  let boxesSkipped = 0;

  for (const box of boxes) {
    if (
      !Number.isFinite(box.x) ||
      !Number.isFinite(box.y) ||
      !Number.isFinite(box.width) ||
      !Number.isFinite(box.height) ||
      box.width <= 0 ||
      box.height <= 0
    ) {
      boxesSkipped++;
      continue;
    }
    const rx = Math.round((box.x + scrollX) * scaleX);
    const ry = Math.round((box.y + scrollY) * scaleY);
    const rw = Math.round(box.width * scaleX);
    const rh = Math.round(box.height * scaleY);

    if (
      ![rx, ry, rw, rh].every(Number.isFinite) ||
      rx + rw <= 0 ||
      ry + rh <= 0 ||
      rx >= img.width ||
      ry >= img.height ||
      rw < 2 ||
      rh < 2
    ) {
      boxesSkipped++;
      continue;
    }

    const cx = Math.max(0, rx);
    const cy = Math.max(0, ry);
    const cw = Math.min(img.width - cx, rx + rw - cx);
    const ch = Math.min(img.height - cy, ry + rh - cy);

    strokeRect(img, cx, cy, cw, ch, 2, 225, 29, 72);
    const labelY = cy >= 12 ? cy - 11 : cy;
    drawLabel(img, box.label, cx, labelY);
    boxesDrawn++;
  }

  const bytes = await encodePng(img);
  return { bytes, boxesDrawn, boxesSkipped };
}
