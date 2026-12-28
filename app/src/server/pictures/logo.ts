import sharp, { type Sharp } from "sharp";

import { isAllowedBlobUrl } from "@/lib/blobUrl";
import { readBodyAtMost } from "@/lib/boundedBody";
import { fetchWithinLimit } from "@/lib/fetchWithTimeout";

import { colorLuminance, contrastRatio, hexOf, INK, luminance } from "./colors";

/** The business's logo: read from our storage, its main color, and how it goes on the picture. */

const LOGO_TIMEOUT_MS = 5_000;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
/** The upload stores at most 600 by 300; this only stops a file that claims far more. */
const LOGO_MAX_PIXELS = 4_000_000;

const openLogo = (logo: Buffer) => sharp(logo, { limitInputPixels: LOGO_MAX_PIXELS });

/** Red, green, blue and alpha, four bytes a pixel, whatever the file held. */
const pixelsOf = (picture: Sharp) =>
  picture.ensureAlpha().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });

/** The logo's file; null when it is not in our own storage or does not come. */
export async function fetchLogo(url: string): Promise<Buffer | null> {
  if (!isAllowedBlobUrl(url)) return null;
  const response = await fetchWithinLimit(url, { redirect: "error" }, LOGO_TIMEOUT_MS);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    return null;
  }
  // It reads only the headers and the body, which an answer has as a request does.
  const body = await readBodyAtMost(response as unknown as Request, LOGO_MAX_BYTES);
  return body.ok ? body.bytes : null;
}

/** The logo's main color, or null when it is only black, white and gray. Rejects for a file that is no picture. */
export async function mainColor(logo: Buffer): Promise<string | null> {
  const { data } = await pixelsOf(openLogo(logo).resize(96, 96, { fit: "inside", withoutEnlargement: true }));
  // Colors that look alike share a group: twelve hues, each dark, middle or bright.
  const groups = new Map<string, { count: number; r: number; g: number; b: number }>();
  let seen = 0;
  for (let at = 0; at < data.length; at += 4) {
    if (data[at + 3] < 128) continue;
    seen += 1;
    const [r, g, b] = [data[at], data[at + 1], data[at + 2]];
    const max = Math.max(r, g, b);
    const spread = max - Math.min(r, g, b);
    if (spread < 40) continue; // gray, black or white
    const hue = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
    const key = `${Math.round(hue * 2) % 12}-${max > 170 ? 2 : max > 85 ? 1 : 0}`;
    const group = groups.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
    group.count += 1;
    group.r += r;
    group.g += g;
    group.b += b;
    groups.set(key, group);
  }
  const main = [...groups.values()].sort((a, b) => b.count - a.count).at(0);
  if (!main || main.count < seen * 0.05) return null;
  return hexOf([main.r / main.count, main.g / main.count, main.b / main.count]);
}

export interface LogoMark {
  uri: string;
  width: number;
  height: number;
  /** The color of the plate behind it, when part of the logo would vanish on the picture. */
  plate: string | null;
}

/** The logo at its size on the picture; null when it can't be read or shows nothing. */
export async function logoMark(logo: Buffer, background: string): Promise<LogoMark | null> {
  try {
    const png = await openLogo(logo).resize(420, 112, { fit: "inside", withoutEnlargement: true }).png().toBuffer();
    const { data, info } = await pixelsOf(sharp(png));
    const behind = colorLuminance(background);
    let seen = 0;
    let light = 0;
    let lost = 0;
    for (let at = 0; at < data.length; at += 4) {
      if (data[at + 3] < 128) continue;
      const pixel = luminance([data[at], data[at + 1], data[at + 2]]);
      seen += 1;
      if (contrastRatio(pixel, 1) < 1.6) light += 1;
      if (contrastRatio(pixel, behind) < 1.6) lost += 1;
    }
    if (seen === 0) return null;
    const plate = lost / seen < 0.15 ? null : light / seen > 0.5 ? INK : "#ffffff";
    return { uri: `data:image/png;base64,${png.toString("base64")}`, width: info.width, height: info.height, plate };
  } catch {
    return null;
  }
}
