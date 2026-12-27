import { createHmac, timingSafeEqual } from "node:crypto";

import sharp, { type Metadata } from "sharp";

import { fetchWithinLimit } from "@/lib/fetchWithTimeout";

import {
  INSTAGRAM_MAX_ASPECT,
  INSTAGRAM_MAX_WIDTH,
  INSTAGRAM_MIN_ASPECT,
  instagramCropSize,
  instagramOutputSize,
} from "@/lib/instagramShape";

// The shape rule lives in lib (R88-P item 3), so Create's preview says a photo
// will be cropped by the same rule this copy is cropped with.
export { INSTAGRAM_MAX_ASPECT, INSTAGRAM_MAX_WIDTH, INSTAGRAM_MIN_ASPECT, instagramCropSize, instagramOutputSize };

/**
 * Instagram's own copy of a photo (added 2026-11 after a live test).
 *
 * Instagram fetches a photo from a public URL and refuses anything that is not
 * a JPEG or whose shape is outside 4:5 (portrait) to 1.91:1 (landscape). Phone
 * photos are often 3:4 or 9:16, so they failed. Instead of the stored blob,
 * the Instagram client now hands Instagram a signed URL on this app
 * (`/api/instagram-photo`), which serves the photo as a JPEG cropped into that
 * range around its most interesting part (sharp's "attention" strategy) and at
 * most 1,440 px wide. The stored photo, and every other platform, is unchanged.
 */

/** Route that serves the copy (app/api/instagram-photo/route.ts). */
export const INSTAGRAM_PHOTO_PATH = "/api/instagram-photo";
/** How long a signed URL works: Instagram fetches while the container is created. */
export const INSTAGRAM_PHOTO_URL_TTL_MS = 2 * 60 * 60 * 1000;
/** Largest stored photo the route will read (the upload route caps media at 512 MB). */
export const INSTAGRAM_PHOTO_MAX_SOURCE_BYTES = 50 * 1024 * 1024;

function signingSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    throw new Error("NEXTAUTH_SECRET must be set to sign Instagram photo URLs.");
  }
  return secret;
}

/**
 * Which copy: `feed` is cropped into 4:5..1.91:1; `story` (2026-11-10) keeps the
 * photo's shape, since a Story is usually 9:16 and the IG User Media reference
 * recommends 9:16 for a Story image.
 */
export type InstagramPhotoFit = "feed" | "story";

function signature(src: string, expiresAt: number, fit: InstagramPhotoFit): string {
  // The feed string is the one signed before Stories existed, so a feed URL
  // handed out just before a deploy still verifies after it.
  const signed = `instagram-photo\n${src}\n${expiresAt}` + (fit === "story" ? "\nstory" : "");
  return createHmac("sha256", signingSecret()).update(signed).digest("hex");
}

/** The URL Instagram is given for `src` (a stored blob URL). */
export function instagramPhotoUrl(
  appBaseUrl: string,
  src: string,
  now: number = Date.now(),
  fit: InstagramPhotoFit = "feed",
): string {
  const expiresAt = now + INSTAGRAM_PHOTO_URL_TTL_MS;
  const url = new URL(INSTAGRAM_PHOTO_PATH, appBaseUrl);
  url.searchParams.set("src", src);
  url.searchParams.set("exp", String(expiresAt));
  if (fit === "story") url.searchParams.set("fit", "story");
  url.searchParams.set("sig", signature(src, expiresAt, fit));
  return url.toString();
}

/**
 * True when (src, exp, sig, fit) was signed by {@link instagramPhotoUrl} and has
 * not expired. `fit` is the URL's `fit` parameter: absent (null) for the feed
 * copy, "story" for the Story copy; anything else is refused.
 */
export function verifyInstagramPhotoRequest(
  src: string | null,
  exp: string | null,
  sig: string | null,
  now: number = Date.now(),
  fit: string | null = null,
): src is string {
  if (!src || !exp || !sig || !/^\d{1,16}$/.test(exp) || !/^[0-9a-f]{64}$/.test(sig)) {
    return false;
  }
  if (fit !== null && fit !== "story") {
    return false;
  }
  const expiresAt = Number(exp);
  if (expiresAt < now) {
    return false;
  }
  const expected = Buffer.from(signature(src, expiresAt, fit === "story" ? "story" : "feed"), "hex");
  const given = Buffer.from(sig, "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * The image URL to give Instagram for a stored photo: the signed copy on this
 * app, or the stored URL itself when the app has no public address Instagram
 * could reach (no NEXTAUTH_URL, or a localhost one in local development).
 */
export function instagramImageUrl(
  mediaUrl: string,
  appBaseUrl: string | undefined,
  fit: InstagramPhotoFit = "feed",
): string {
  if (!appBaseUrl) return mediaUrl;
  let host: string;
  try {
    host = new URL(appBaseUrl).hostname;
  } catch {
    return mediaUrl;
  }
  if (host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost")) {
    return mediaUrl;
  }
  return instagramPhotoUrl(appBaseUrl, mediaUrl, Date.now(), fit);
}

/** A Story copy's size: the same shape, at most {@link INSTAGRAM_MAX_WIDTH} wide. */
function storyOutputSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, INSTAGRAM_MAX_WIDTH / width);
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** (width, height) after the EXIF orientation is applied (orientations 5-8 swap them). */
function orientedSize(metadata: Metadata): { width: number; height: number } {
  const width = metadata.width ?? 0;
  const height = metadata.height ?? 0;
  return (metadata.orientation ?? 1) >= 5 ? { width: height, height: width } : { width, height };
}

/**
 * Red team 2026-12-24: the store keeps whatever bytes a page uploaded under a
 * photo's type, so bytes that open as markup (an SVG, HTML) or a PDF are
 * refused before sharp parses them, as the logo path refuses SVG. A byte-order
 * mark and leading whitespace are skipped.
 */
function looksLikeMarkupOrPdf(input: Buffer): boolean {
  let start = 0;
  if (input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) start = 3;
  while (start < input.length && start < 1024 && /\s/.test(String.fromCharCode(input[start]))) start += 1;
  return input[start] === 0x3c /* < */ || input.subarray(start, start + 5).toString("latin1") === "%PDF-";
}

/**
 * The photo as Instagram accepts it: an upright JPEG, at most
 * {@link INSTAGRAM_MAX_WIDTH} wide, and for the feed cropped into range. A Story
 * copy keeps its shape. A JPEG that already fits is returned as is.
 */
export async function toInstagramJpeg(input: Buffer, fit: InstagramPhotoFit = "feed"): Promise<Buffer> {
  if (looksLikeMarkupOrPdf(input)) {
    throw new Error("The file is not a photo (SVG, HTML or PDF)");
  }
  const metadata = await sharp(input, { failOn: "none" }).metadata();
  if (metadata.format === "svg" || metadata.format === "pdf") {
    throw new Error("The file is not a photo (SVG or PDF)");
  }
  const { width, height } = orientedSize(metadata);
  if (!width || !height) {
    throw new Error("Could not read the photo's size");
  }

  const crop = fit === "story" ? null : instagramCropSize(width, height);
  const upright = (metadata.orientation ?? 1) === 1;
  if (metadata.format === "jpeg" && !crop && upright && width <= INSTAGRAM_MAX_WIDTH) {
    return input;
  }

  const target = crop ?? { width, height };
  const { width: outWidth, height: outHeight } =
    fit === "story" ? storyOutputSize(width, height) : instagramOutputSize(target.width, target.height);

  return sharp(input, { failOn: "none" })
    .rotate() // apply the EXIF orientation, then drop it
    .resize(outWidth, outHeight, { fit: "cover", position: sharp.strategy.attention })
    .flatten({ background: "#ffffff" }) // a JPEG has no transparency
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
}

/**
 * R88-P item 3: how much of a stored photo is read for its size: its header is
 * at the start. A phone or camera JPEG can put a full EXIF block (up to 64 KB),
 * an ICC profile and XMP before the size, so 64 KB was not enough (R88 lead).
 */
export const INSTAGRAM_SHAPE_READ_BYTES = 256 * 1024;

/**
 * R88-P item 3 (fix round 1): does the feed copy of this stored photo get
 * cropped? An unknown size is false: it only means no note.
 */
export async function instagramPhotoWouldCrop(src: string, timeoutMs: number): Promise<boolean> {
  const size = await storedPhotoSize(src, timeoutMs);
  return size !== null && instagramCropSize(size.width, size.height) !== null;
}

/**
 * A stored photo's upright size. Only the head of the photo is asked for (a
 * ranged read of {@link INSTAGRAM_SHAPE_READ_BYTES}; a storage that sends the
 * whole file is read no further) and its size read from the header. Null on any
 * failure, or with no answer within `timeoutMs`; it never throws.
 */
export async function storedPhotoSize(
  src: string,
  timeoutMs: number,
): Promise<{ width: number; height: number } | null> {
  try {
    const response = await fetchWithinLimit(
      src,
      { headers: { Range: `bytes=0-${INSTAGRAM_SHAPE_READ_BYTES - 1}` } },
      timeoutMs,
    );
    if (!response.ok || !response.body) return null;
    const head = await readHead(response.body, INSTAGRAM_SHAPE_READ_BYTES);
    // Red team 2026-12-24: never draw an SVG or a PDF here either (toInstagramJpeg).
    if (looksLikeMarkupOrPdf(head)) return null;
    const metadata = await sharp(head, { failOn: "none" }).metadata();
    if (metadata.format === "svg" || metadata.format === "pdf") return null;
    const size = orientedSize(metadata);
    return size.width > 0 && size.height > 0 ? size : null;
  } catch {
    return null;
  }
}

/** The first `max` bytes of a body; the rest is not read. */
async function readHead(body: ReadableStream<Uint8Array>, max: number): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < max) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, max);
}
