import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  INSTAGRAM_MAX_WIDTH,
  INSTAGRAM_PHOTO_URL_TTL_MS,
  instagramCropSize,
  instagramImageUrl,
  instagramOutputSize,
  instagramPhotoUrl,
  toInstagramJpeg,
  verifyInstagramPhotoRequest,
} from "./instagramPhoto";

const SRC = "https://store.public.blob.vercel-storage.com/1-abc-IMG_5252.jpg";
const NOW = Date.parse("2026-11-08T12:00:00Z");

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function params(url: string) {
  const parsed = new URL(url);
  return {
    src: parsed.searchParams.get("src"),
    exp: parsed.searchParams.get("exp"),
    sig: parsed.searchParams.get("sig"),
  };
}

describe("instagramPhotoUrl / verifyInstagramPhotoRequest", () => {
  it("signs a URL on the app that verifies until it expires", () => {
    const url = instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW);
    const { src, exp, sig } = params(url);

    expect(url.startsWith("https://vibesocials.wtf/api/instagram-photo?")).toBe(true);
    expect(src).toBe(SRC);
    expect(Number(exp)).toBe(NOW + INSTAGRAM_PHOTO_URL_TTL_MS);
    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW)).toBe(true);
    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW + INSTAGRAM_PHOTO_URL_TTL_MS + 1)).toBe(false);
  });

  it("refuses a changed source, a changed expiry, a bad signature or missing parts", () => {
    const { src, exp, sig } = params(instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW));

    expect(verifyInstagramPhotoRequest(`${src}x`, exp, sig, NOW)).toBe(false);
    expect(verifyInstagramPhotoRequest(src, String(Number(exp) + 1), sig, NOW)).toBe(false);
    expect(verifyInstagramPhotoRequest(src, exp, "0".repeat(64), NOW)).toBe(false);
    expect(verifyInstagramPhotoRequest(src, exp, "not-hex", NOW)).toBe(false);
    expect(verifyInstagramPhotoRequest(null, exp, sig, NOW)).toBe(false);
    expect(verifyInstagramPhotoRequest(src, null, sig, NOW)).toBe(false);
  });

  it("refuses a URL signed with another secret", () => {
    const { src, exp, sig } = params(instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW));
    vi.stubEnv("NEXTAUTH_SECRET", "rotated-secret");
    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW)).toBe(false);
  });
});

describe("instagramCropSize", () => {
  it.each([
    ["3:4 portrait (the live-test photo)", 768, 1024, { width: 768, height: 960 }],
    ["9:16 portrait", 1080, 1920, { width: 1080, height: 1350 }],
    ["3:1 panorama", 3000, 1000, { width: 1910, height: 1000 }],
  ])("crops %s into range", (_name, width, height, expected) => {
    expect(instagramCropSize(width, height)).toEqual(expected);
  });

  it.each([
    ["4:5", 1080, 1350],
    ["square", 1080, 1080],
    ["4:3 landscape", 4032, 3024],
    ["1.91:1", 1910, 1000],
  ])("leaves %s alone", (_name, width, height) => {
    expect(instagramCropSize(width, height)).toBeNull();
  });

  // Review finding: rounding the cut side up landed these a hair outside the range.
  it.each([
    [1170, 2532],
    [1290, 2796],
    [750, 1334],
    [1500, 701],
    [999, 3001],
    [4001, 2],
  ])("keeps %i x %i inside 4:5..1.91:1 after the crop and the resize", (width, height) => {
    const crop = instagramCropSize(width, height) ?? { width, height };
    const out = instagramOutputSize(crop.width, crop.height);
    for (const size of [crop, out]) {
      expect(size.width * 5).toBeGreaterThanOrEqual(size.height * 4);
      expect(size.width * 100).toBeLessThanOrEqual(size.height * 191);
    }
    expect(out.width).toBeLessThanOrEqual(INSTAGRAM_MAX_WIDTH);
  });
});

describe("instagramImageUrl", () => {
  it("uses the signed copy on a public app URL", () => {
    expect(instagramImageUrl(SRC, "https://vibesocials.wtf")).toMatch(
      /^https:\/\/vibesocials\.wtf\/api\/instagram-photo\?src=/,
    );
  });

  it.each([undefined, "", "http://localhost:3000", "http://127.0.0.1:3000", "http://app.localhost", "not a url"])(
    "falls back to the stored URL when Instagram could not reach the app (%s)",
    (base) => {
      expect(instagramImageUrl(SRC, base)).toBe(SRC);
    },
  );
});

describe("toInstagramJpeg", () => {
  const solid = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } } });

  async function sizeOf(buffer: Buffer) {
    const metadata = await sharp(buffer).metadata();
    return { format: metadata.format, width: metadata.width, height: metadata.height };
  }

  // Red team 2026-12-24: the store keeps whatever bytes a page uploads under a
  // photo's type, so an SVG (or a PDF) labelled image/jpeg must never reach
  // the renderer, as the logo path already refuses SVG.
  it("refuses an SVG or a PDF whatever its type said, before it is drawn", async () => {
    const svg = Buffer.from(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000"><rect width="1000" height="1000"/></svg>',
    );
    const padded = Buffer.concat([Buffer.from("\ufeff  \n"), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>')]);
    const pdf = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF");
    for (const input of [svg, padded, pdf]) {
      await expect(toInstagramJpeg(input)).rejects.toThrow("not a photo");
    }
  });

  it("crops a 3:4 JPEG to 4:5", async () => {
    const out = await toInstagramJpeg(await solid(768, 1024).jpeg().toBuffer());
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: 768, height: 960 });
  });

  it("crops a 9:16 photo to 4:5 and keeps it within 1,440 px wide", async () => {
    const out = await toInstagramJpeg(await solid(2160, 3840).jpeg().toBuffer());
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: INSTAGRAM_MAX_WIDTH, height: 1800 });
  });

  it("turns a transparent PNG into a JPEG", async () => {
    const png = await sharp({
      create: { width: 1000, height: 1000, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    expect(await sizeOf(await toInstagramJpeg(png))).toEqual({ format: "jpeg", width: 1000, height: 1000 });
  });

  it("applies the EXIF orientation before measuring the shape", async () => {
    // Stored 1024 wide x 768 tall, tagged "rotate 90": upright it is 768 x 1024 (3:4).
    const rotated = await solid(1024, 768).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const out = await toInstagramJpeg(rotated);
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: 768, height: 960 });
    expect((await sharp(out).metadata()).orientation ?? 1).toBe(1);
  });

  it("returns a JPEG that already fits unchanged", async () => {
    const fits = await solid(1080, 1350).jpeg().toBuffer();
    expect(await toInstagramJpeg(fits)).toBe(fits);
  });

  it("shrinks a wide-enough but oversized JPEG to 1,440 px wide", async () => {
    const out = await toInstagramJpeg(await solid(4032, 3024).jpeg().toBuffer());
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: 1440, height: 1080 });
  });
});

// 2026-11-10: a Story photo keeps its shape (9:16 is what a Story wants); only
// the feed copy is cropped into 4:5..1.91:1.
describe("the Story copy", () => {
  const solid = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: { r: 30, g: 120, b: 200 } } });

  async function sizeOf(buffer: Buffer) {
    const metadata = await sharp(buffer).metadata();
    return { format: metadata.format, width: metadata.width, height: metadata.height };
  }

  it("signs fit=story, and the signature covers it", () => {
    const url = instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW, "story");
    const { src, exp, sig } = params(url);
    expect(new URL(url).searchParams.get("fit")).toBe("story");

    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW, "story")).toBe(true);
    // The same signature does not serve the other copy, either way round.
    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW)).toBe(false);
    const feed = params(instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW));
    expect(verifyInstagramPhotoRequest(feed.src, feed.exp, feed.sig, NOW, "story")).toBe(false);
    expect(verifyInstagramPhotoRequest(src, exp, sig, NOW, "other")).toBe(false);
  });

  it("leaves the feed URL exactly as before (no fit parameter)", () => {
    const url = instagramPhotoUrl("https://vibesocials.wtf", SRC, NOW);
    expect(new URL(url).searchParams.has("fit")).toBe(false);
  });

  it("instagramImageUrl hands out the Story copy when asked", () => {
    expect(new URL(instagramImageUrl(SRC, "https://vibesocials.wtf", "story")).searchParams.get("fit")).toBe("story");
    expect(instagramImageUrl(SRC, undefined, "story")).toBe(SRC);
  });

  it("keeps a 9:16 photo 9:16, within 1,440 px wide", async () => {
    const out = await toInstagramJpeg(await solid(2160, 3840).jpeg().toBuffer(), "story");
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: INSTAGRAM_MAX_WIDTH, height: 2560 });
  });

  it("keeps a 3:4 photo uncropped and turns a PNG into a JPEG", async () => {
    const out = await toInstagramJpeg(await solid(768, 1024).png().toBuffer(), "story");
    expect(await sizeOf(out)).toEqual({ format: "jpeg", width: 768, height: 1024 });
  });

  it("returns an upright JPEG that is small enough unchanged", async () => {
    const fits = await solid(1080, 1920).jpeg().toBuffer();
    expect(await toInstagramJpeg(fits, "story")).toBe(fits);
  });
});
