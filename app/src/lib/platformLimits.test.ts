import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { Platform } from "@prisma/client";

import {
  PLATFORM_CAPTION_LIMITS,
  TEXT_ONLY_PLATFORMS,
  mediaKindOf,
  platformAcceptsTextOnly,
  textPostsEnabled,
  platformAcceptsMedia,
  unsupportedMediaReason,
  filesSentTo,
  platformFilesReason,
  platformSizeReason,
  GBP_VIDEO_MAX_BYTES,
  INSTAGRAM_VIDEO_MAX_BYTES,
  INSTAGRAM_GIF_REASON,
  INSTAGRAM_STORY_VIDEO_MAX_BYTES,
  LINKEDIN_VIDEO_MAX_BYTES,
} from "./platformLimits";
import { UPLOAD_ALLOWED_CONTENT_TYPES } from "./mediaInput";

describe("PLATFORM_CAPTION_LIMITS", () => {
  // Locks the exact values so a future accidental edit (e.g. someone "fixing"
  // a null, or fat-fingering a limit) fails CI instead of silently changing
  // what the composer preview predicts. Client behavior itself is separately
  // locked by xClient.test.ts / tiktokClient.test.ts.
  it("sets X's client-enforced limit to 280 graphemes with a '...' ellipsis", () => {
    expect(PLATFORM_CAPTION_LIMITS.x).toEqual({ charLimit: 280, unit: "xWeight", ellipsis: "..." });
  });

  // R65: TikTok's Direct Post reference counts the title "in UTF-16 runes".
  it("sets TikTok's client-enforced limit to 2200 UTF-16 units with no ellipsis", () => {
    expect(PLATFORM_CAPTION_LIMITS.tiktok).toEqual({ charLimit: 2200, unit: "utf16" });
    expect(PLATFORM_CAPTION_LIMITS.tiktok.ellipsis).toBeUndefined();
  });

  it("sets Instagram's client-enforced limit to 2200 graphemes with no ellipsis (2026-11-01 audit)", () => {
    // Instagram rejects a longer caption outright, which used to surface as a
    // failed publish; instagramClient.ts now truncates to this same number.
    expect(PLATFORM_CAPTION_LIMITS.instagram).toEqual({ charLimit: 2200, unit: "grapheme" });
    expect(PLATFORM_CAPTION_LIMITS.instagram.ellipsis).toBeUndefined();
  });

  it("caps a Google Business Profile post at 1,500 characters", () => {
    expect(PLATFORM_CAPTION_LIMITS.google_business_profile).toEqual({ charLimit: 1500, unit: "grapheme", ellipsis: "..." });
  });

  it("linkedin: 3000 with '...' ellipsis (fix round 1, M6)", () => {
    expect(PLATFORM_CAPTION_LIMITS.linkedin).toEqual({ charLimit: 3000, unit: "grapheme", ellipsis: "..." });
  });

  it("has no client-side caption limit for facebook_page", () => {
    expect(PLATFORM_CAPTION_LIMITS.facebook_page).toEqual({ charLimit: null, unit: null });
  });

  // R52 platform-clients L1: YouTube's description limit is 5,000 UTF-8 bytes
  // (lib/youtubeDescription.ts). charLimit stays null: no grapheme count applies,
  // so the footer rule (captionFooter.ts) keeps YouTube's footer as before.
  it("youtube: no character limit, 5,000 UTF-8 bytes with '…'", () => {
    expect(PLATFORM_CAPTION_LIMITS.youtube).toEqual({ charLimit: null, unit: "utf8Byte", utf8ByteLimit: 5000, ellipsis: "…" });
  });

  it("gives no other platform a byte limit", () => {
    for (const [platform, limit] of Object.entries(PLATFORM_CAPTION_LIMITS)) {
      if (platform !== "youtube") expect(limit.utf8ByteLimit).toBeUndefined();
    }
  });

  it("covers every Platform enum member exactly once (no silent gaps)", () => {
    expect(Object.keys(PLATFORM_CAPTION_LIMITS).sort()).toEqual(
      [
        "x",
        "tiktok",
        "youtube",
        "instagram",
        "linkedin",
        "facebook_page",
        "google_business_profile",
        "pinterest",
      ].sort(),
    );
  });

  // Pinterest refuses a Pin whose description is over 800 characters
  // (PinCreate.description maxLength), so the client cuts it there. R53
  // platform-clients L1: a JSON maxLength counts code points, and
  // fitPinterestDescription cuts on them, so the limit is in code points.
  it("Pinterest: the description limit, 800 code points, with an ellipsis", () => {
    expect(PLATFORM_CAPTION_LIMITS.pinterest).toEqual({ charLimit: 800, unit: "codePoint", ellipsis: "..." });
  });

  // R53: each entry names the unit its client counts in, so the preview and
  // counter count in it instead of guessing; null only where nothing is cut.
  it("names every platform's unit", () => {
    expect(Object.fromEntries(Object.entries(PLATFORM_CAPTION_LIMITS).map(([p, l]) => [p, l.unit]))).toEqual({
      x: "xWeight",
      tiktok: "utf16",
      youtube: "utf8Byte",
      instagram: "grapheme",
      linkedin: "grapheme",
      facebook_page: null,
      google_business_profile: "grapheme",
      pinterest: "codePoint",
    });
  });
});

describe("mediaKindOf", () => {
  it.each([
    ["video/mp4", "video"],
    ["video/quicktime", "video"],
    ["image/jpeg", "image"],
    ["image/png", "image"],
    // The clients use plain, case-sensitive prefix checks; so does this.
    ["VIDEO/MP4", null],
    ["application/pdf", null],
    ["", null],
  ])("%j -> %j", (mimeType, expected) => {
    expect(mediaKindOf(mimeType)).toBe(expected);
  });
});

describe("platformAcceptsMedia (rules read from each platform client — see PLATFORM_ACCEPTED_MEDIA)", () => {
  // [platform, accepts video/mp4, accepts image/jpeg]
  const table: Array<[Platform, boolean, boolean]> = [
    ["youtube", true, false], // youtubeClient.ts:65-75 — video only
    ["tiktok", true, false], // tiktokClient.ts:654-658 — video only
    ["facebook_page", true, true], // facebookPageClient.ts — photo to /photos, video to /videos
    ["instagram", true, true], // instagramClient.ts:126-161 — REELS (video) or IMAGE
    ["x", true, true], // xClient.ts:528-537 — image or video
    ["linkedin", true, true], // linkedinClient.ts:619-643 — video or image
    ["google_business_profile", true, true], // googleBusinessProfileClient.ts — photo post, video to gallery
    ["pinterest", true, true], // pinterestClient.ts — image Pin by URL, video Pin by upload
  ];

  it("Pinterest takes MP4 and MOV videos but not WebM, and says why", () => {
    expect(platformAcceptsMedia("pinterest", "video/quicktime")).toBe(true);
    expect(platformAcceptsMedia("pinterest", "video/webm")).toBe(false);
    expect(unsupportedMediaReason("pinterest", "video/webm")).toBe("MP4 or MOV only");
  });

  it.each(table)("%s: video=%s image=%s", (platform, video, image) => {
    expect(platformAcceptsMedia(platform, "video/mp4")).toBe(video);
    expect(platformAcceptsMedia(platform, "image/jpeg")).toBe(image);
  });

  it("covers every Platform enum member", () => {
    expect(table.map(([platform]) => platform).sort()).toEqual(
      Object.keys(PLATFORM_CAPTION_LIMITS).sort(),
    );
  });

  it("accepts every platform while no media has been chosen yet (null / undefined)", () => {
    for (const [platform] of table) {
      expect(platformAcceptsMedia(platform, null)).toBe(true);
      expect(platformAcceptsMedia(platform, undefined)).toBe(true);
    }
  });

  it("accepts nothing for a file that is neither an image nor a video", () => {
    for (const [platform] of table) {
      expect(platformAcceptsMedia(platform, "application/pdf")).toBe(false);
      expect(platformAcceptsMedia(platform, "")).toBe(false);
    }
  });
});

describe("unsupportedMediaReason", () => {
  it("explains a video-only platform given an image", () => {
    expect(unsupportedMediaReason("youtube", "image/png")).toBe("Video only");
    expect(unsupportedMediaReason("tiktok", "image/png")).toBe("Video only");
  });

  it("has no reason for Facebook Page given a video (it takes images and videos since 2026-11-08)", () => {
    expect(unsupportedMediaReason("facebook_page", "video/mp4")).toBeNull();
    expect(unsupportedMediaReason("facebook_page", "image/png")).toBeNull();
  });

  it("is null when the platform accepts the media (or none is chosen)", () => {
    expect(unsupportedMediaReason("youtube", "video/mp4")).toBeNull();
    expect(unsupportedMediaReason("x", "image/png")).toBeNull();
    expect(unsupportedMediaReason("youtube", null)).toBeNull();
  });

  it("names an unrecognised file type for any platform", () => {
    expect(unsupportedMediaReason("x", "application/pdf")).toBe("Unsupported file type");
  });

  // LinkedIn's Images API takes JPG, GIF and PNG; its Videos API, MP4 (docs,
  // checked 2026-11-09). MOV, the iPhone's format, stays allowed.
  it("LinkedIn: refuses WebP images and WebM videos, with the formats it takes", () => {
    expect(platformAcceptsMedia("linkedin", "image/webp")).toBe(false);
    expect(unsupportedMediaReason("linkedin", "image/webp")).toBe("JPG, PNG or GIF only");
    expect(platformAcceptsMedia("linkedin", "video/webm")).toBe(false);
    expect(unsupportedMediaReason("linkedin", "video/webm")).toBe("MP4 or MOV only");
    for (const ok of ["image/jpeg", "image/png", "image/gif", "video/mp4", "video/quicktime"]) {
      expect(platformAcceptsMedia("linkedin", ok)).toBe(true);
    }
    // Other platforms are unchanged.
    expect(platformAcceptsMedia("x", "image/webp")).toBe(true);
    expect(platformAcceptsMedia("facebook_page", "video/webm")).toBe(true);
  });
});

// R17 CC2: formats the platforms' docs refuse, checked by the lead 2026-11-15.
// Instagram Reels and video Stories: "Container: MOV or MP4". Google Business
// Profile photos: "Format: JPG or PNG". Every answer for every platform and
// every type the upload token allows is pinned, so nothing else moved.
describe("media answers over every platform and every uploadable type (R17)", () => {
  const OK = null;
  const expected: Record<Platform, Record<string, string | null>> = {
    youtube: {
      "image/jpeg": "Video only", "image/png": "Video only", "image/gif": "Video only", "image/webp": "Video only",
      "video/mp4": OK, "video/quicktime": OK, "video/webm": OK,
    },
    tiktok: {
      "image/jpeg": "Video only", "image/png": "Video only", "image/gif": "Video only", "image/webp": "Video only",
      "video/mp4": OK, "video/quicktime": OK, "video/webm": OK,
    },
    facebook_page: {
      "image/jpeg": OK, "image/png": OK, "image/gif": OK, "image/webp": "JPG, PNG or GIF only",
      "video/mp4": OK, "video/quicktime": OK, "video/webm": OK,
    },
    instagram: {
      // R88-P: a GIF would go out as its first frame only.
      "image/jpeg": OK, "image/png": OK, "image/gif": INSTAGRAM_GIF_REASON, "image/webp": OK,
      "video/mp4": OK, "video/quicktime": OK, "video/webm": "MP4 or MOV only",
    },
    x: {
      "image/jpeg": OK, "image/png": OK, "image/gif": OK, "image/webp": OK,
      "video/mp4": OK, "video/quicktime": OK, "video/webm": OK,
    },
    linkedin: {
      "image/jpeg": OK, "image/png": OK, "image/gif": OK, "image/webp": "JPG, PNG or GIF only",
      "video/mp4": OK, "video/quicktime": OK, "video/webm": "MP4 or MOV only",
    },
    google_business_profile: {
      "image/jpeg": OK, "image/png": OK, "image/gif": "JPG or PNG only", "image/webp": "JPG or PNG only",
      "video/mp4": OK, "video/quicktime": OK, "video/webm": OK,
    },
    pinterest: {
      "image/jpeg": OK, "image/png": OK, "image/gif": OK, "image/webp": OK,
      "video/mp4": OK, "video/quicktime": OK, "video/webm": "MP4 or MOV only",
    },
  };

  it("covers every platform and every type the upload allows", () => {
    expect(Object.keys(expected).sort()).toEqual(Object.keys(PLATFORM_CAPTION_LIMITS).sort());
    for (const answers of Object.values(expected)) {
      expect(Object.keys(answers).sort()).toEqual([...UPLOAD_ALLOWED_CONTENT_TYPES].sort());
    }
  });

  for (const [platform, answers] of Object.entries(expected) as Array<[Platform, Record<string, string | null>]>) {
    for (const [mimeType, reason] of Object.entries(answers)) {
      it(`${platform} + ${mimeType}: ${reason ?? "accepted"}`, () => {
        expect(unsupportedMediaReason(platform, mimeType)).toBe(reason);
        expect(platformAcceptsMedia(platform, mimeType)).toBe(reason === null);
      });
    }
  }
});

describe("TEXT_ONLY_PLATFORMS (posts without a photo)", () => {
  it("lists exactly Facebook, X, LinkedIn and Google Business Profile", () => {
    expect([...TEXT_ONLY_PLATFORMS].sort()).toEqual(
      ["facebook_page", "google_business_profile", "linkedin", "x"],
    );
  });

  it("platformAcceptsTextOnly is true for those four and false for the platforms that need a file", () => {
    for (const platform of ["facebook_page", "x", "linkedin", "google_business_profile"] as Platform[]) {
      expect(platformAcceptsTextOnly(platform)).toBe(true);
    }
    for (const platform of ["instagram", "tiktok", "youtube", "pinterest"] as Platform[]) {
      expect(platformAcceptsTextOnly(platform)).toBe(false);
    }
  });
});

describe("textPostsEnabled (release switch)", () => {
  it("is on: posts without a photo can be created", () => {
    expect(textPostsEnabled()).toBe(true);
  });
});

// R21 platform-clients M1: a post with several photos is judged, for each
// platform, on every file that platform receives, not on the first alone.
describe("platformFilesReason: every file a platform receives", () => {
  const jpg = "image/jpeg";
  const webp = "image/webp";
  const all = ["linkedin", "facebook_page", "instagram", "x", "google_business_profile", "pinterest"] as const;

  it("how many files each platform receives", () => {
    expect(filesSentTo("linkedin", 7)).toBe(7);
    expect(filesSentTo("facebook_page", 7)).toBe(7);
    expect(filesSentTo("instagram", 7)).toBe(7);
    expect(filesSentTo("x", 7)).toBe(4);
    expect(filesSentTo("x", 3)).toBe(3);
    expect(filesSentTo("google_business_profile", 7)).toBe(1);
    expect(filesSentTo("pinterest", 7)).toBe(1);
    expect(filesSentTo("youtube", 7)).toBe(1);
    expect(filesSentTo("tiktok", 7)).toBe(1);
  });

  it("all JPEG: unchanged for every platform", () => {
    for (const platform of all) {
      expect(platformFilesReason(platform, [jpg, jpg, jpg])).toBe(unsupportedMediaReason(platform, jpg));
    }
    expect(platformFilesReason("youtube", [jpg, jpg])).toBe("Video only");
  });

  it("one file or none: the single-file answer", () => {
    for (const platform of all) {
      expect(platformFilesReason(platform, [webp])).toBe(unsupportedMediaReason(platform, webp));
      expect(platformFilesReason(platform, webp)).toBe(unsupportedMediaReason(platform, webp));
      expect(platformFilesReason(platform, null)).toBeNull();
      expect(platformFilesReason(platform, [])).toBeNull();
    }
  });

  it.each([
    ["first", [webp, jpg, jpg], 1],
    ["middle", [jpg, webp, jpg], 2],
    ["last", [jpg, jpg, webp], 3],
  ])("a WebP %s: LinkedIn and Facebook refuse it and name the photo", (_where, types, n) => {
    expect(platformFilesReason("linkedin", types)).toBe(`photo ${n} is WebP; JPG or PNG only`);
    expect(platformFilesReason("facebook_page", types)).toBe(`photo ${n} is WebP; JPG or PNG only`);
    expect(platformFilesReason("instagram", types)).toBeNull();
    expect(platformFilesReason("x", types)).toBeNull();
    expect(platformFilesReason("pinterest", types)).toBeNull();
    // Google takes the first photo only, so only a WebP first is refused.
    expect(platformFilesReason("google_business_profile", types)).toBe(n === 1 ? "photo 1 is WebP; JPG or PNG only" : null);
  });

  // R22 pages L1: a several-photo post takes JPEG, PNG and WebP only (no GIF),
  // so the reason names the formats both rules allow.
  it("a single WebP keeps the single-file text; in a set, JPG or PNG only", () => {
    expect(platformFilesReason("facebook_page", [webp])).toBe("JPG, PNG or GIF only");
    expect(platformFilesReason("linkedin", webp)).toBe("JPG, PNG or GIF only");
    expect(platformFilesReason("facebook_page", [jpg, webp])).toBe("photo 2 is WebP; JPG or PNG only");
    expect(platformFilesReason("linkedin", [jpg, webp])).toBe("photo 2 is WebP; JPG or PNG only");
  });

  it("Google and Pinterest are judged on the first file only", () => {
    expect(platformFilesReason("google_business_profile", [jpg, webp, webp])).toBeNull();
    expect(platformFilesReason("pinterest", ["video/mp4", "video/webm"])).toBeNull();
    expect(platformFilesReason("pinterest", ["video/webm", "video/mp4"])).toBe("file 1 is WebM; MP4 or MOV only");
  });

  it("X is judged on its first 4 of a 5-photo post", () => {
    const fifthBad = [jpg, jpg, jpg, jpg, "video/webm"];
    expect(platformFilesReason("x", fifthBad)).toBeNull();
    expect(platformFilesReason("linkedin", fifthBad)).toBe("file 5 is WebM; MP4 or MOV only");
    expect(platformFilesReason("x", [jpg, jpg, jpg, "application/pdf", jpg])).toBe("Unsupported file type");
    expect(platformFilesReason("x", [jpg, jpg, jpg, jpg, "application/pdf"])).toBeNull();
  });

  it("order no longer changes the answer for LinkedIn", () => {
    expect(platformFilesReason("linkedin", [jpg, webp, jpg])).not.toBeNull();
    expect(platformFilesReason("linkedin", [webp, jpg, jpg])).not.toBeNull();
  });
});

// R73-C: the size and mode limits the publish step enforces, judged before
// sending. Each limit is checked at the byte below, at, and above it.
describe("platformSizeReason", () => {
  const MiB = 1024 * 1024;
  const video = (sizeBytes: number | null | undefined, mimeType = "video/mp4") => [{ mimeType, sizeBytes }];

  const cases: Array<{ platform: Platform; limit: number; story?: boolean; reason: string }> = [
    { platform: "google_business_profile", limit: 75 * MiB, reason: "over Google's 75 MB video limit" },
    { platform: "instagram", limit: 300 * MiB, reason: "over Instagram's 300 MB video limit" },
    { platform: "instagram", limit: 100 * MiB, story: true, reason: "over Instagram's 100 MB Story video limit" },
    { platform: "linkedin", limit: 500 * MiB, reason: "over LinkedIn's 500 MB video limit" },
  ];
  for (const { platform, limit, story, reason } of cases) {
    it(`${platform}${story ? " Story" : ""}: below and at ${limit} bytes pass, one byte more is refused`, () => {
      const context = { instagramStory: story === true };
      expect(platformSizeReason(platform, video(limit - 1), context)).toBeNull();
      expect(platformSizeReason(platform, video(limit), context)).toBeNull();
      expect(platformSizeReason(platform, video(limit + 1), context)).toBe(reason);
    });
  }

  it("Instagram: a 150 MB video is fine for the feed, refused for a Story", () => {
    expect(platformSizeReason("instagram", video(150 * MiB), { instagramStory: false })).toBeNull();
    expect(platformSizeReason("instagram", video(150 * MiB), { instagramStory: true })).toBe(
      "over Instagram's 100 MB Story video limit",
    );
  });

  it("Pinterest: any video is refused in test mode, accepted live; a photo is fine in both", () => {
    expect(platformSizeReason("pinterest", video(1000), { pinterestTestMode: true })).toBe(
      "photos only while Pinterest is in test mode",
    );
    expect(platformSizeReason("pinterest", video(null), { pinterestTestMode: true })).toBe(
      "photos only while Pinterest is in test mode",
    );
    expect(platformSizeReason("pinterest", video(1000), { pinterestTestMode: false })).toBeNull();
    expect(platformSizeReason("pinterest", video(1000))).toBeNull();
    expect(platformSizeReason("pinterest", [{ mimeType: "image/jpeg", sizeBytes: 1000 }], { pinterestTestMode: true })).toBeNull();
  });

  it("a photo is never refused by size", () => {
    const huge = [{ mimeType: "image/jpeg", sizeBytes: 2000 * MiB }];
    for (const platform of ["google_business_profile", "instagram", "linkedin", "pinterest"] as Platform[]) {
      expect(platformSizeReason(platform, huge, { instagramStory: true })).toBeNull();
    }
  });

  it("an unknown size gives no reason (the publish check still holds)", () => {
    for (const platform of ["google_business_profile", "instagram", "linkedin"] as Platform[]) {
      expect(platformSizeReason(platform, video(null), { instagramStory: true })).toBeNull();
      expect(platformSizeReason(platform, video(undefined))).toBeNull();
    }
  });

  it("no file, or a platform without a size rule, gives no reason", () => {
    expect(platformSizeReason("google_business_profile", [])).toBeNull();
    expect(platformSizeReason("youtube", video(5000 * MiB))).toBeNull();
    expect(platformSizeReason("x", video(5000 * MiB))).toBeNull();
  });

  // The limits live here because the clients are server code the browser must
  // not import; these tests read each client's own number, so they can't drift.
  it("the byte limits equal the clients' own", () => {
    const read = (file: string) =>
      readFileSync(join(__dirname, "..", "server", "platforms", file), "utf8").replace(/\r\n/g, "\n");
    const gbp = read("googleBusinessProfileClient.ts");
    expect(gbp).toMatch(/const GBP_VIDEO_MAX_BYTES = 75 \* 1024 \* 1024;/);
    expect(GBP_VIDEO_MAX_BYTES).toBe(75 * MiB);
    // Instagram's and LinkedIn's clients hold their limits only in the
    // sentences they show after a refusal; read as MiB like Google's.
    const instagram = read("instagramClient.ts");
    const reelMb = Number(/15 minutes long and under (\d+) MB/.exec(instagram)?.[1]);
    const storyMb = Number(/60 seconds long and under (\d+) MB/.exec(instagram)?.[1]);
    expect(INSTAGRAM_VIDEO_MAX_BYTES).toBe(reelMb * MiB);
    expect(INSTAGRAM_STORY_VIDEO_MAX_BYTES).toBe(storyMb * MiB);
    const linkedinMb = Number(/between 75 KB and (\d+) MB/.exec(read("linkedinClient.ts"))?.[1]);
    expect(LINKEDIN_VIDEO_MAX_BYTES).toBe(linkedinMb * MiB);
    expect(read("pinterestClient.ts")).toMatch(/kind === "video" && apiEnv === "sandbox"/);
  });
});
