import type { Box } from "../types";
import { bottom, right } from "./geometry";

export type ScanLayers = { paper: ImageData; ink: ImageData };

const lightPaper = (data: Uint8ClampedArray, i: number) =>
  Math.min(data[i], data[i + 1], data[i + 2]) >= 150;

/** A stencil can also be a small logo on a normal scanned document.
 * Require substantial separate ink and actual overlap with light artwork
 * before switching from the normal OCR path to paper restoration. */
export function hasOverprintedInk(
  original: ImageData,
  paper: ImageData,
  scale: number
): boolean {
  // Some scanners leave white holes exactly under the black strokes. Look
  // for tone in the surrounding half-character area, including between strokes.
  const step = Math.max(1, Math.round(6 * scale));
  const { width, height, data } = original;
  let dark = 0,
    separate = 0,
    overprint = 0;
  for (let top = 0; top < height; top += step)
    for (let left = 0; left < width; left += step) {
      let ink = 0,
        tint = 0;
      for (let y = top; y < Math.min(height, top + step); y++)
        for (let x = left; x < Math.min(width, left + step); x++) {
          const i = (y * width + x) * 4;
          const black = data[i] + data[i + 1] + data[i + 2] < 384;
          if (black) dark++;
          if (!lightPaper(paper.data, i)) continue;
          if (black) ink++;
          if (
            Math.min(paper.data[i], paper.data[i + 1], paper.data[i + 2]) < 230
          )
            tint++;
        }
      separate += ink;
      if (tint >= step * step * 0.05) overprint += ink;
    }
  return separate > dark / 4 && overprint >= Math.max(16, separate * 0.001);
}

// Black ink darkens each paper channel by the same factor, including at
// antialiased edges. Divide out light paper only on the recognition copy.
export function normalizeScanPaper(input: ImageData, paper: ImageData): void {
  const pixels = input.data;
  for (let i = 0; i < pixels.length; i += 4) {
    if (!lightPaper(paper.data, i)) continue;
    for (let c = i; c < i + 3; c++)
      pixels[c] = (255 * pixels[c]) / paper.data[c];
  }
}

export function replacementBox(box: Box, scale: number) {
  const x = Math.floor(box.x * scale) - 3;
  const y = Math.floor(box.y * scale) - 3;
  return {
    x,
    y,
    width: Math.ceil(right(box) * scale) + 3 - x,
    height: Math.ceil(bottom(box) * scale) + 3 - y,
  };
}

// A dark mark already present on the paper would print twice. A colored
// foreground mark could be a signature. Check the entire area we restore.
export function canRestore(box: Box, { paper, ink }: ScanLayers): boolean {
  for (let y = Math.max(0, box.y); y < Math.min(paper.height, bottom(box)); y++)
    for (
      let x = Math.max(0, box.x);
      x < Math.min(paper.width, right(box));
      x++
    ) {
      const i = (y * paper.width + x) * 4;
      if (!lightPaper(paper.data, i)) return false;
      const r = ink.data[i],
        g = ink.data[i + 1],
        b = ink.data[i + 2];
      if (Math.max(r, g, b) - Math.min(r, g, b) > 28) return false;
    }
  return true;
}
