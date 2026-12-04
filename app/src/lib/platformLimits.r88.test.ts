import { describe, expect, it } from "vitest";

import {
  instagramVideoWidthNote,
  platformAcceptsMedia,
  platformSizeReason,
  unsupportedMediaReason,
} from "./platformLimits";

const MB = 1024 * 1024;

// R88-P: what the app already knows a platform refuses or changes is said, and
// the platform unticked, before the post is sent.
describe("an animated GIF on X (R88-P item 2)", () => {
  it("a 6 MB GIF unticks X with the reason", () => {
    expect(platformSizeReason("x", [{ mimeType: "image/gif", sizeBytes: 6 * MB }])).toBe(
      "GIFs up to 5 MB",
    );
  });

  it("a 4 MB GIF does not", () => {
    expect(platformSizeReason("x", [{ mimeType: "image/gif", sizeBytes: 4 * MB }])).toBeNull();
  });

  it("a 6 MB JPEG is not held to the GIF limit", () => {
    expect(platformSizeReason("x", [{ mimeType: "image/jpeg", sizeBytes: 6 * MB }])).toBeNull();
  });
});

describe("a GIF on Instagram (R88-P item 4)", () => {
  it("unticks Instagram with the reason", () => {
    expect(platformAcceptsMedia("instagram", "image/gif")).toBe(false);
    expect(unsupportedMediaReason("instagram", "image/gif")).toBe(
      "GIFs post as a still frame",
    );
  });

  it("a JPEG still goes", () => {
    expect(platformAcceptsMedia("instagram", "image/jpeg")).toBe(true);
  });
});

describe("a video's measured length (R88-P item 5)", () => {
  const video = (durationSec: number | null) => [{ mimeType: "video/mp4", sizeBytes: 10 * MB, durationSec }];

  it("Google: 31 s unticked, 30 s not", () => {
    expect(platformSizeReason("google_business_profile", video(31))).toBe(
      "videos up to 30 seconds",
    );
    expect(platformSizeReason("google_business_profile", video(30))).toBeNull();
  });

  it("an Instagram Reel: 2 s and 16 min unticked, 3 s and 15 min not", () => {
    const reason = "videos 3 seconds to 15 minutes";
    expect(platformSizeReason("instagram", video(2))).toBe(reason);
    expect(platformSizeReason("instagram", video(16 * 60))).toBe(reason);
    expect(platformSizeReason("instagram", video(3))).toBeNull();
    expect(platformSizeReason("instagram", video(15 * 60))).toBeNull();
  });

  it("a Story only on Instagram is judged by the Story rule, not the Reel one", () => {
    expect(platformSizeReason("instagram", video(16 * 60), { instagramStory: true, instagramStoryOnly: true })).toBeNull();
  });

  it("Feed and Story on Instagram still holds the Reel to its length", () => {
    expect(platformSizeReason("instagram", video(2), { instagramStory: true })).toBe(
      "videos 3 seconds to 15 minutes",
    );
  });

  it("LinkedIn: 2 s and 31 min unticked, 3 s and 30 min not", () => {
    const reason = "videos 3 seconds to 30 minutes";
    expect(platformSizeReason("linkedin", video(2))).toBe(reason);
    expect(platformSizeReason("linkedin", video(31 * 60))).toBe(reason);
    expect(platformSizeReason("linkedin", video(3))).toBeNull();
    expect(platformSizeReason("linkedin", video(30 * 60))).toBeNull();
  });

  // Fix round 1: judged in whole seconds, rounded.
  it("Google: a phone's 30.03 s clip stays ticked, 30.6 s is unticked", () => {
    expect(platformSizeReason("google_business_profile", video(30.03))).toBeNull();
    expect(platformSizeReason("google_business_profile", video(30.6))).toBe("videos up to 30 seconds");
  });

  it("a Reel: 2.4 s unticked, 2.6 s ticked", () => {
    expect(platformSizeReason("instagram", video(2.4))).toBe("videos 3 seconds to 15 minutes");
    expect(platformSizeReason("instagram", video(2.6))).toBeNull();
  });

  it("an unknown length leaves every platform ticked", () => {
    for (const platform of ["google_business_profile", "instagram", "linkedin"] as const) {
      expect(platformSizeReason(platform, video(null))).toBeNull();
      expect(platformSizeReason(platform, [{ mimeType: "video/mp4", sizeBytes: 10 * MB }])).toBeNull();
    }
  });
});

describe("a video wider than Instagram asks for (R88-P item 1b)", () => {
  it("a 3840-wide video gets the note", () => {
    expect(instagramVideoWidthNote(3840)).toBe(
      "Instagram asks for videos at most 1920 pixels wide. If Instagram refuses this one, export it at 1080p.",
    );
  });

  it("1920 wide, or a width not read, gets none", () => {
    expect(instagramVideoWidthNote(1920)).toBeNull();
    expect(instagramVideoWidthNote(null)).toBeNull();
    expect(instagramVideoWidthNote(undefined)).toBeNull();
  });
});
