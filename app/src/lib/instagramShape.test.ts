import { describe, expect, it } from "vitest";

import { instagramCropPreviewNote } from "./instagramShape";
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
