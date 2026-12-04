import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { INSTAGRAM_SHAPE_READ_BYTES, instagramPhotoWouldCrop } from "./instagramPhoto";

/**
 * R88 lead (second review of R88-P): a phone or camera JPEG can carry a full
 * 64 KB EXIF block and an ICC profile before its size marker, so a 64 KB head
 * never reached the size and such photos got no crop note.
 */

/** A JPEG with `appBytes` of APP segments (each at most 65,533 bytes of data) before its frame. */
async function jpegWithBigHeader(width: number, height: number, appBytes: number[]): Promise<Buffer> {
  const plain = await sharp({ create: { width, height, channels: 3, background: "#3366aa" } })
    .jpeg()
    .toBuffer();
  const segments = appBytes.map((size, index) => {
    const marker = 0xe1 + index; // APP1, APP2, ...
    const segment = Buffer.alloc(size + 4, 0x20);
    segment[0] = 0xff;
    segment[1] = marker;
    segment.writeUInt16BE(size + 2, 2);
    return segment;
  });
  // SOI, then the big segments, then everything the plain JPEG had after its SOI.
  return Buffer.concat([plain.subarray(0, 2), ...segments, plain.subarray(2)]);
}

function serveWhole(file: Buffer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(new Uint8Array(file), { status: 200 })),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("instagramPhotoWouldCrop with a large header", () => {
  it("finds the size of a 4:1 photo whose EXIF and ICC blocks fill the first 64 KB", async () => {
    const file = await jpegWithBigHeader(2000, 500, [65_000, 5_000]);
    expect(file.indexOf(Buffer.from([0xff, 0xc0]))).toBeGreaterThan(64 * 1024);
    serveWhole(file);
    expect(await instagramPhotoWouldCrop("https://blob.example/photo.jpg", 3_000)).toBe(true);
  });

  it("reads no more than its head of a file", async () => {
    expect(INSTAGRAM_SHAPE_READ_BYTES).toBeLessThanOrEqual(256 * 1024);
  });

  it("still says a 4:5 photo with a large header is not cropped", async () => {
    const file = await jpegWithBigHeader(800, 1000, [65_000, 5_000]);
    serveWhole(file);
    expect(await instagramPhotoWouldCrop("https://blob.example/photo.jpg", 3_000)).toBe(false);
  });
});
