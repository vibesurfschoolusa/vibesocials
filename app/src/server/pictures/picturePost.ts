import { ImageResponse } from "next/og";
import sharp from "sharp";

import { isBrandColor } from "@/lib/autoFill";

import { FONT_NAME, pictureCard } from "./card";
import { pictureColors } from "./colors";
import { hasEveryLetter, pictureFont, plainLine } from "./font";
import { HEIGHT, WIDTH, wordsSize } from "./layout";
import { fetchLogo, logoMark, mainColor } from "./logo";

/**
 * Picture posts (weekly auto-fill, "When photos run out"): draws a tip, an
 * answer or a service as a picture with the business's logo and color.
 */

export type PictureLook = "solid" | "light";

export interface PictureStyle {
  /** "" where it isn't known. */
  name: string;
  color: string;
  logo: Buffer | null;
}

/** For a business without a color of its own: no choice, and no logo or one in black and white. */
const NEUTRAL_COLOR = "#243042";

/** Reads the logo; a logo that can't be read leaves the name alone. Never throws. */
export async function loadPictureStyle(business: {
  /** From readBusinessName: a workspace can still have the name sign-up gave it. */
  name: string | null;
  logoUrl: string | null;
  brandColor: string | null;
}): Promise<PictureStyle> {
  let logo: Buffer | null = null;
  let logoColor: string | null = null;
  try {
    const file = business.logoUrl ? await fetchLogo(business.logoUrl) : null;
    // Reading its color also proves that the file is a picture.
    logoColor = file ? await mainColor(file) : null;
    logo = file;
  } catch {
    console.warn("[Picture Posts] The logo couldn't be read; drawing without it");
  }
  const chosen = isBrandColor(business.brandColor) ? business.brandColor : null;
  return { name: business.name ?? "", color: chosen ?? logoColor ?? NEUTRAL_COLOR, logo };
}

/** The words' size, or null when the picture can't show the text. */
function sizeFor(words: string, detail: string): number | null {
  if (!words || !hasEveryLetter(words) || !hasEveryLetter(detail)) return null;
  return wordsSize(words, detail);
}

/** Whether the picture can show these words: every letter is in the font and they fit at a readable size. */
export function canDrawPicture(text: { words: string; detail: string }): boolean {
  return sizeFor(plainLine(text.words), plainLine(text.detail)) !== null;
}

/** The name without the letters the font lacks; "" when no letter or number is left. */
function drawableName(name: string): string {
  const drawable = plainLine([...plainLine(name)].filter(pictureFont.hasLetter).join(""));
  return /[\p{L}\p{N}]/u.test(drawable) ? drawable : "";
}

/** A 1080 by 1350 JPEG. Throws only when canDrawPicture is false. */
export async function drawPicture(
  text: { words: string; detail: string; look: PictureLook },
  style: PictureStyle,
): Promise<Buffer> {
  const words = plainLine(text.words);
  const detail = plainLine(text.detail);
  const size = sizeFor(words, detail);
  if (size === null) throw new Error("The picture can't show these words");
  const colors = pictureColors(style.color, text.look);
  const mark = style.logo ? await logoMark(style.logo, colors.background) : null;
  const drawn = new ImageResponse(pictureCard({ words, size, detail, name: drawableName(style.name), colors, mark }), {
    width: WIDTH,
    height: HEIGHT,
    fonts: [{ name: FONT_NAME, data: pictureFont.bytes, weight: 400, style: "normal" }],
  });
  return sharp(Buffer.from(await drawn.arrayBuffer()))
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
    .toBuffer();
}
