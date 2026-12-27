import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

import { INSTAGRAM_SHAPE_READ_BYTES, instagramPhotoWouldCrop, storedPhotoSize } from "./instagramPhoto";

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

// Red team 2026-12-24: the crop note reads the stored file's head too, so an
// SVG or PDF stored under a photo type is never handed to sharp here either.
describe("instagramPhotoWouldCrop with a file that is not a photo", () => {
  it("says nothing about the shape of a wide SVG or a PDF", async () => {
    serveWhole(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="2000" height="500"><rect width="2000" height="500"/></svg>'));
    expect(await instagramPhotoWouldCrop("https://blob.example/photo.jpg", 3_000)).toBe(false);
    serveWhole(Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n"));
    expect(await instagramPhotoWouldCrop("https://blob.example/photo.jpg", 3_000)).toBe(false);
  });
});

// Review 27 Dec 2026: auto-fill puts photos of one shape together, so it needs the size itself.
describe("storedPhotoSize", () => {
  it("is the size a person sees: a phone photo stored on its side is turned upright", async () => {
    const onItsSide = await sharp({ create: { width: 400, height: 300, channels: 3, background: "#3366aa" } })
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toBuffer();
    serveWhole(onItsSide);
    expect(await storedPhotoSize("https://blob.example/photo.jpg", 3_000)).toEqual({ width: 300, height: 400 });
  });

  it("is null, never an error, for a missing file, a file that is no photo, or no answer", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("gone", { status: 404 })));
    expect(await storedPhotoSize("https://blob.example/photo.jpg", 3_000)).toBeNull();
    serveWhole(Buffer.from("not a photo"));
    expect(await storedPhotoSize("https://blob.example/photo.jpg", 3_000)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    expect(await storedPhotoSize("https://blob.example/photo.jpg", 3_000)).toBeNull();
  });
});
