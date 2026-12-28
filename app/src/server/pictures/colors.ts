import type { PictureLook } from "./picturePost";

/** The picture's colors, from the business's one color. All are "#rrggbb". */

/** Near-black. */
export const INK = "#16181d";
const WHITE = "#ffffff";
const BLACK = "#000000";

type Rgb = readonly [number, number, number];

const rgbOf = (color: string): Rgb => [
  parseInt(color.slice(1, 3), 16),
  parseInt(color.slice(3, 5), 16),
  parseInt(color.slice(5, 7), 16),
];

export function hexOf(rgb: Rgb): string {
  return `#${rgb.map((value) => Math.round(value).toString(16).padStart(2, "0")).join("")}`;
}

function mix(from: string, to: string, share: number): string {
  const [a, b] = [rgbOf(from), rgbOf(to)];
  const between = (index: 0 | 1 | 2) => a[index] + (b[index] - a[index]) * share;
  return hexOf([between(0), between(1), between(2)]);
}

/** WCAG's relative luminance, 0 to 1. */
export function luminance(rgb: Rgb): number {
  const [r, g, b] = rgb.map((value) => {
    const part = value / 255;
    return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG's contrast ratio of two luminances, 1 to 21. */
export const contrastRatio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);

export const colorLuminance = (color: string) => luminance(rgbOf(color));
const contrast = (a: string, b: string) => contrastRatio(colorLuminance(a), colorLuminance(b));

/** White on the color, darkened a little when it needs it; near-black on a light one. */
function solidColors(brand: string): { background: string; text: string } {
  if (contrast(WHITE, brand) < 3) return { background: brand, text: INK };
  let background = brand;
  for (let share = 0.05; contrast(WHITE, background) < 4.5; share += 0.05) background = mix(brand, BLACK, share);
  return { background, text: WHITE };
}

export interface PictureColors {
  background: string;
  words: string;
  detail: string;
  name: string;
}

export function pictureColors(brand: string, look: PictureLook): PictureColors {
  if (look === "solid") {
    const { background, text } = solidColors(brand);
    return { background, words: text, detail: mix(text, background, 0.14), name: text };
  }
  const background = mix(brand, WHITE, contrast(brand, WHITE) < 3 ? 0.72 : 0.93);
  const onTint = contrast(brand, background);
  const words = onTint >= 4.5 ? brand : onTint >= 3 ? solidColors(brand).background : INK;
  return { background, words, detail: mix(INK, background, 0.2), name: INK };
}
