import { describe, expect, it } from "vitest";

import { instagramCropPreviewNote, instagramMixedShapesNote, instagramShapeOf } from "./instagramShape";
import { instagramCropSize } from "@/server/platforms/instagramPhoto";

// R88-P item 3: Create's Instagram preview says a photo will be cropped, by
// the same rule the photo route crops with.
describe("instagramCropPreviewNote", () => {
  it("a 9:16 photo will be cropped", () => {
    expect(instagramCropPreviewNote(1080, 1920)).toBe("Instagram will crop this photo to fit 4:5 to 1.91:1.");
  });

  it("a 4:5 or 1.91:1 photo will not", () => {
    expect(instagramCropPreviewNote(800, 1000)).toBeNull();
    expect(instagramCropPreviewNote(1910, 1000)).toBeNull();
  });

  it("unknown dimensions say nothing", () => {
    expect(instagramCropPreviewNote(0, 0)).toBeNull();
  });

  it("agrees with the crop the photo route makes", () => {
    for (const [w, h] of [[1080, 1920], [800, 1000], [3000, 1000], [1000, 1000], [1170, 2532]]) {
      expect(instagramCropPreviewNote(w, h) !== null).toBe(instagramCropSize(w, h) !== null);
    }
  });
});

// Review 27 Dec 2026: Instagram crops every photo of a post to the first one's shape.
describe("instagramShapeOf", () => {
  it("is the shape after Instagram's own crop, to one decimal", () => {
    expect(instagramShapeOf(1080, 1350)).toBe(0.8);
    expect(instagramShapeOf(1080, 1920)).toBe(0.8); // 9:16 is cropped to 4:5
    expect(instagramShapeOf(3024, 4032)).toBe(0.8); // 3:4, a phone held upright
    expect(instagramShapeOf(1000, 1000)).toBe(1);
    expect(instagramShapeOf(6000, 4000)).toBe(1.5);
    expect(instagramShapeOf(4000, 1000)).toBe(1.9);
  });

  it("is unknown without a size", () => {
    expect(instagramShapeOf(0, 1000)).toBeNull();
    expect(instagramShapeOf(1000, 0)).toBeNull();
  });
});

describe("instagramMixedShapesNote", () => {
  it("counts the photos that lose a part, against the first one's shape", () => {
    expect(instagramMixedShapesNote([0.8, 1.5, 0.8, 1.5])).toBe(
      "Instagram crops every photo to the shape of the first one, so part of 2 photos will be cut off.",
    );
    expect(instagramMixedShapesNote([1.5, 0.8])).toContain("part of 1 photo will be cut off.");
  });

  it("says nothing for equal shapes, one photo, none, or a size not read yet", () => {
    for (const shapes of [[1.5, 1.5], [0.8], [], [null, 0.8], [0.8, null]]) expect(instagramMixedShapesNote(shapes)).toBeNull();
  });
});
