/**
 * Instagram's photo shape (added 2026-11 after a live test; moved here for
 * R88-P item 3). Instagram refuses a feed photo whose shape is outside 4:5
 * (portrait) to 1.91:1 (landscape), so the app's copy of it
 * (server/platforms/instagramPhoto.ts) is cropped into that range. Create's
 * preview reads the same rule to say a photo will be cropped, and the
 * Instagram client to say on the result that it was.
 */

import { countWord } from "./plural";

/** Tallest shape Instagram accepts: 4:5 portrait. */
export const INSTAGRAM_MIN_ASPECT = 4 / 5;
/** Widest shape Instagram accepts: 1.91:1 landscape. */
export const INSTAGRAM_MAX_ASPECT = 1.91;
/** Instagram shows feed photos at most 1,440 px wide. */
export const INSTAGRAM_MAX_WIDTH = 1440;

/** The result's note for a feed photo cropped at publish. */
export const INSTAGRAM_CROPPED_NOTE = "Photo cropped to fit Instagram's shape (4:5 to 1.91:1).";

/**
 * Create's line under Instagram's preview for a photo of this size, or null
 * when it fits or its size is unknown (0). Never blocks: the copy is cropped.
 */
export function instagramCropPreviewNote(width: number, height: number): string | null {
  if (!(width > 0) || !(height > 0)) return null;
  return instagramCropSize(width, height) === null ? null : "Instagram will crop this photo to fit 4:5 to 1.91:1.";
}

/**
 * A photo's shape on Instagram: width over height once cropped into range, to
 * one decimal (0.8 upright, 1 square, 1.5 wide); null when its size is unknown.
 * Instagram crops every photo of a post to the first one's shape ("Carousel
 * images are all cropped based on the first image in the carousel",
 * https://developers.facebook.com/docs/instagram-platform/content-publishing/),
 * so photos of equal shape lose next to nothing in one post.
 */
export function instagramShapeOf(width: number, height: number): number | null {
  if (!(width > 0) || !(height > 0)) return null;
  const shown = instagramCropSize(width, height) ?? { width, height };
  return Math.round((shown.width / shown.height) * 10) / 10;
}

/**
 * Create's line under a set whose photos have different shapes, first photo
 * first, or null when Instagram shows them all alike. A shape not known yet
 * (null) says nothing.
 */
export function instagramMixedShapesNote(shapes: readonly (number | null)[]): string | null {
  const [first, ...others] = shapes;
  if (first === undefined || first === null) return null;
  const cut = others.filter((shape) => shape !== null && shape !== first).length;
  if (cut === 0) return null;
  return `Instagram crops every photo to the shape of the first one, so part of ${cut} ${countWord(cut, "photo", "photos")} will be cut off.`;
}

/**
 * The crop that brings (width, height) into Instagram's range, or null when it
 * is already in range. Only one side is cut: a too-tall photo loses height, a
 * too-wide photo loses width.
 */
export function instagramCropSize(width: number, height: number): { width: number; height: number } | null {
  if (isTooTall(width, height)) {
    return { width, height: tallestHeightFor(width) };
  }
  if (isTooWide(width, height)) {
    return { width: widestWidthFor(height), height };
  }
  return null;
}

/**
 * The output size for a (cropped) photo: at most {@link INSTAGRAM_MAX_WIDTH}
 * wide, and still inside 4:5..1.91:1 after rounding to whole pixels.
 */
export function instagramOutputSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, INSTAGRAM_MAX_WIDTH / width);
  let outWidth = Math.max(1, Math.round(width * scale));
  let outHeight = Math.max(1, Math.round(height * scale));
  if (isTooTall(outWidth, outHeight)) {
    outHeight = tallestHeightFor(outWidth);
  } else if (isTooWide(outWidth, outHeight)) {
    outWidth = widestWidthFor(outHeight);
  }
  return { width: outWidth, height: outHeight };
}

// The range checks use whole numbers (4:5 and 191:100), not the float
// constants: 768 / 0.8 is 959.999... in floating point, and a cut side rounded
// the wrong way (e.g. 1170 x 2532 -> 1170 x 1463) lands a hair outside the range.
function isTooTall(width: number, height: number): boolean {
  return width * 5 < height * 4;
}
function isTooWide(width: number, height: number): boolean {
  return width * 100 > height * 191;
}
function tallestHeightFor(width: number): number {
  return Math.max(1, Math.floor((width * 5) / 4));
}
function widestWidthFor(height: number): number {
  return Math.max(1, Math.floor((height * 191) / 100));
}
