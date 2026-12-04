import { describe, expect, it } from "vitest";

import {
  buildPlatformPreview,
  googlePhoneNote,
  reviewShortenedLine,
  shortenedLine,
  shortenedPlatforms,
  youtubeHashtagNote,
  youtubeTitleLine,
} from "./platformPreview";
import { computeInstagramCaption, fitInstagramTags } from "@/server/platforms/instagramClient";
import { computeYouTubeTitle } from "@/server/platforms/youtubeClient";

const tags = (count: number) => Array.from({ length: count }, (_, index) => `#tag${index + 1}`).join(" ");

// R88-P item 6: one rule says which platforms get a shortened caption.
describe("which platforms shorten the caption", () => {
  const long = "word ".repeat(400).trim(); // 1,999 characters: over X's 280 and Google's 1,500

  it("names X and Google Business Profile for a 2,000-character caption", () => {
    const platforms = shortenedPlatforms({
      platforms: ["facebook_page", "x", "google_business_profile", "linkedin"],
      caption: long,
    });
    expect(platforms).toEqual(["x", "google_business_profile"]);
    expect(shortenedLine(platforms)).toBe("Will be shortened for X and Google Business Profile.");
    expect(reviewShortenedLine(platforms)).toBe("X and Google Business Profile get a shortened version.");
  });

  it("is the same rule as the preview's Will be shortened", () => {
    for (const platform of ["x", "google_business_profile", "linkedin", "instagram"] as const) {
      const cut = buildPlatformPreview({ platform, caption: long }).willTruncate;
      expect(shortenedPlatforms({ platforms: [platform], caption: long }).includes(platform)).toBe(cut);
    }
  });

  it("reads a platform's own caption and leaves out a Story", () => {
    expect(
      shortenedPlatforms({ platforms: ["x", "facebook_page"], caption: "short", overrides: { x: long } }),
    ).toEqual(["x"]);
    expect(shortenedPlatforms({ platforms: ["x"], caption: long, storyOnly: ["x"] })).toEqual([]);
  });

  it("says nothing when nothing is cut", () => {
    const platforms = shortenedPlatforms({ platforms: ["x", "google_business_profile"], caption: "Sunny day" });
    expect(platforms).toEqual([]);
    expect(shortenedLine(platforms)).toBeNull();
    expect(reviewShortenedLine(platforms)).toBeNull();
  });

  it("one platform reads in the singular on the review page", () => {
    expect(reviewShortenedLine(["x"])).toBe("X gets a shortened version.");
  });
});

// R88-P item 7: the preview shows what Instagram is sent, hashtags fitted.
describe("Instagram's preview with too many hashtags", () => {
  const caption = `Surf day ${tags(35)}`;

  it("equals what instagramClient sends", () => {
    const preview = buildPlatformPreview({ platform: "instagram", caption });
    expect(preview.rendered).toBe(fitInstagramTags(computeInstagramCaption(caption)).caption);
    expect(preview.rendered).not.toContain("#tag31");
  });

  it("is marked", () => {
    expect(buildPlatformPreview({ platform: "instagram", caption }).tagNote).toBe(
      "Hashtags after the 30th are left out.",
    );
    expect(buildPlatformPreview({ platform: "instagram", caption: `Surf ${tags(30)}` }).tagNote).toBeUndefined();
  });
});

// R88-P item 8: Create shows the title YouTube gets, from the client's own function.
describe("the YouTube title on Create", () => {
  it("is the title the client sends", () => {
    const caption = `${"🏄‍♂️".repeat(30)} Great waves today. More tomorrow.`;
    const title = computeYouTubeTitle({ caption, baseCaption: caption, mediaItem: { baseCaption: "" } });
    expect(youtubeTitleLine({ platform: "youtube", caption })).toBe(`YouTube title: ${title}`);
  });

  it("shows nothing with no caption", () => {
    expect(youtubeTitleLine({ platform: "youtube", caption: "" })).toBeNull();
  });
});

// R88-P item 10.
describe("more than 60 hashtags on a YouTube video", () => {
  it("61 hashtags get the note", () => {
    expect(youtubeHashtagNote({ platform: "youtube", caption: `Waves ${tags(61)}` })).toBe(
      "YouTube ignores every hashtag on a video with more than 60. Use fewer.",
    );
  });

  it("60 do not", () => {
    expect(youtubeHashtagNote({ platform: "youtube", caption: `Waves ${tags(60)}` })).toBeNull();
  });

  it("the footer's hashtags count too", () => {
    expect(
      youtubeHashtagNote({ platform: "youtube", caption: `Waves ${tags(60)}`, user: { defaultHashtags: "#surfschool" } }),
    ).not.toBeNull();
  });
});

// R88-P item 9.
describe("a phone number in a Google post", () => {
  const note = "Google may remove posts with a phone number in the text. Use the Call now button instead.";

  it.each(["Call (512) 555-0123 to book", "Call 512-555-0123", "Ring +44 20 7946 0958 today", "Text 512.555.0123"])(
    "%s gets the note",
    (caption) => {
      expect(googlePhoneNote({ platform: "google_business_profile", caption })).toBe(note);
    },
  );

  it.each(["Open 9 to 5 on 2026-12-04", "Lessons from $45, 10:30 and 14:00", "Since 1998", "Join 1,200 surfers", "On 12.04.2026"])(
    "%s does not",
    (caption) => {
      expect(googlePhoneNote({ platform: "google_business_profile", caption })).toBeNull();
    },
  );
});
