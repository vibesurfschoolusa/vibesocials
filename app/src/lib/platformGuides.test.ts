import { describe, expect, it, vi } from "vitest";

import { PLATFORM_LABELS } from "@/lib/platforms";
import { STILL_REVIEWING } from "@/lib/platformApproval";
import { SUPPORT_EMAIL } from "@/lib/siteInfo";
import type { Platform } from "@prisma/client";

import { guideNote, PLATFORM_GUIDES, platformHelpHref, readyToConnectSentence } from "./platformGuides";

// PLATFORM_LABELS is typed Record<Platform, string>, so its keys are every
// value of the Platform enum.
const ALL_PLATFORMS = Object.keys(PLATFORM_LABELS) as Platform[];

describe("PLATFORM_GUIDES", () => {
  // 2026-12-23: Google holds an unverified Business Profile's posts as Pending,
  // off Search and Maps (support.google.com/business/answer/7342169), so a
  // client checks that before connecting.
  it("asks for a Business Profile that Google has verified, and says why", () => {
    expect(PLATFORM_GUIDES.google_business_profile.needs).toContain(
      "Google has verified the Business Profile. Until it has, Google holds its posts as Pending and does not show them on Search or Maps.",
    );
  });

  it("has a guide for every platform, with at least one need and one step", () => {
    for (const platform of ALL_PLATFORMS) {
      const guide = PLATFORM_GUIDES[platform];
      expect(guide, platform).toBeDefined();
      expect(guide.anchor, platform).toMatch(/^[a-z0-9-]+$/);
      expect(guide.needs.length, platform).toBeGreaterThan(0);
      expect(guide.steps.length, platform).toBeGreaterThan(0);
    }
  });

  // R53 new-customer L2: Instagram's Pages come from the same Facebook sign-in, so the same fix.
  // R118-T item 3: one Facebook login can serve many workspaces, and removing
  // the app on Facebook ends it for all of them, so the safe step comes first.
  it("gives Instagram the Page tips Facebook Page has, in the same words, the safe step first", () => {
    const safe =
      "If the Page you want is not offered: click Connect again (Switch account if one is connected). On Facebook's screen choose to edit the access you gave (Facebook calls it Edit previous settings or Edit access), tick the Page and continue.";
    const last =
      "If it is still not offered: on Facebook open Settings, Business integrations, remove Vibe Socials, then connect again. This disconnects Facebook and Instagram in every workspace connected with that Facebook login, so reconnect each of them afterwards.";
    for (const platform of ["facebook_page", "instagram"] as const) {
      const tips = PLATFORM_GUIDES[platform].tips;
      expect(tips, platform).toContain(safe);
      expect(tips, platform).toContain(last);
      expect(tips.indexOf(safe), platform).toBeLessThan(tips.indexOf(last));
    }
  });

  it("gives every platform its own anchor", () => {
    const anchors = ALL_PLATFORMS.map((platform) => PLATFORM_GUIDES[platform].anchor);
    expect(new Set(anchors).size).toBe(ALL_PLATFORMS.length);
  });

  it("names no email address except SUPPORT_EMAIL", () => {
    for (const platform of ALL_PLATFORMS) {
      const guide = PLATFORM_GUIDES[platform];
      const text = [...guide.needs, ...guide.steps, ...guide.tips, guide.status ?? ""]
        .join("\n")
        .split(SUPPORT_EMAIL)
        .join("");
      expect(text, platform).not.toMatch(/[^\s@]+@[^\s@]+\.[^\s@]+/);
    }
  });

  it("puts the support address in LinkedIn's note, the one that asks the user to write, while it shows", () => {
    if (STILL_REVIEWING.includes("linkedin")) expect(PLATFORM_GUIDES.linkedin.status).toContain(SUPPORT_EMAIL);
    else expect(PLATFORM_GUIDES.linkedin.status).toBeUndefined();
  });

  // R73-T item 1: Meta approved the app on 26 Nov 2026, so Facebook and Instagram connect for everyone.
  it("has no review note for Facebook Page and Instagram", () => {
    expect(PLATFORM_GUIDES.facebook_page.status).toBeUndefined();
    expect(PLATFORM_GUIDES.instagram.status).toBeUndefined();
  });

  // R90-F: follows lib/platformApproval.ts, so approval day changes no test here.
  it("gives every platform STILL_REVIEWING lists its review note, and every other platform none", () => {
    for (const platform of ALL_PLATFORMS) {
      if (STILL_REVIEWING.includes(platform)) {
        expect(PLATFORM_GUIDES[platform].status, platform).toMatch(new RegExp(`^${PLATFORM_LABELS[platform]} is reviewing Vibe Socials\\.`));
      } else {
        expect(PLATFORM_GUIDES[platform].status, platform).toBeUndefined();
      }
    }
  });

  it("has no review note for X, Pinterest, YouTube and Google Business Profile", () => {
    expect(PLATFORM_GUIDES.x.status).toBeUndefined();
    expect(PLATFORM_GUIDES.pinterest.status).toBeUndefined();
    // Google approved the YouTube scopes on 2026-11-11. On 2026-11-12 its
    // Verification Center showed branding and data access verified, and the
    // Business Profile connect asks only for business.manage, a non-sensitive
    // scope: Google's "has not verified this app" screen is gone for both.
    expect(PLATFORM_GUIDES.youtube.status).toBeUndefined();
    expect(PLATFORM_GUIDES.google_business_profile.status).toBeUndefined();
  });

  it("no longer tells anyone to get past Google's unverified-app screen", () => {
    for (const platform of ALL_PLATFORMS) {
      const guide = PLATFORM_GUIDES[platform];
      const text = [...guide.needs, ...guide.steps, ...guide.tips, guide.status ?? ""].join("\n");
      expect(text, platform).not.toMatch(/has not verified|Go to vibesocials\.wtf/);
    }
  });
});

describe("platformHelpHref", () => {
  it("links each platform to its section of /help", () => {
    expect(platformHelpHref("facebook_page")).toBe("/help#facebook-page");
    expect(platformHelpHref("instagram")).toBe("/help#instagram");
    expect(platformHelpHref("youtube")).toBe("/help#youtube");
    expect(platformHelpHref("google_business_profile")).toBe("/help#google-business-profile");
    expect(platformHelpHref("linkedin")).toBe("/help#linkedin");
    expect(platformHelpHref("x")).toBe("/help#x");
    expect(platformHelpHref("tiktok")).toBe("/help#tiktok");
    expect(platformHelpHref("pinterest")).toBe("/help#pinterest");
  });

  it("matches the guide's anchor for every platform", () => {
    for (const platform of ALL_PLATFORMS) {
      expect(platformHelpHref(platform)).toBe(`/help#${PLATFORM_GUIDES[platform].anchor}`);
    }
  });
});

describe("readyToConnectSentence", () => {
  // R90-F: the platforms still reviewing are offered too, read from STILL_REVIEWING,
  // so the sentences hold on approval day as well.
  it("names the offered platforms with no review open, then points to the guide", () => {
    expect(readyToConnectSentence([...STILL_REVIEWING, "youtube", "instagram", "x", "facebook_page", "google_business_profile"])).toBe(
      "YouTube, Instagram, X, Facebook Page and Google Business Profile connect right away today; the others are explained in the",
    );
    // S1 fix round 1: Pinterest's access is still on trial and untested, so it is not promised.
    expect(readyToConnectSentence([...STILL_REVIEWING, "youtube", "x", "pinterest"])).toBe(
      "YouTube and X connect right away today; the others are explained in the",
    );
    expect(readyToConnectSentence(["pinterest", ...STILL_REVIEWING])).toBeNull();
  });

  it("is null when every offered platform has a review open", () => {
    expect(readyToConnectSentence([...STILL_REVIEWING])).toBeNull();
  });

  // R90-F fix round 1: the cases above read STILL_REVIEWING, so they alone would
  // not see an approved platform left out. Here the list is fixed at ["tiktok"].
  it("with only TikTok reviewing, LinkedIn is named among those that connect right away and TikTok is not", async () => {
    vi.resetModules();
    vi.doMock("@/lib/platformApproval", () => ({
      STILL_REVIEWING: ["tiktok"],
      appReviewOpen: (platform: string, mode?: { pinterestTestMode: boolean }) =>
        platform === "pinterest" ? (mode?.pinterestTestMode ?? true) : platform === "tiktok",
    }));
    try {
      const guides = await import("./platformGuides");
      expect(guides.readyToConnectSentence(["tiktok", "youtube", "x", "linkedin"])).toBe(
        "YouTube, X and LinkedIn connect right away today; the others are explained in the",
      );
    } finally {
      vi.doUnmock("@/lib/platformApproval");
      vi.resetModules();
    }
  });
});

// R73-T item 3: the /help note while Pinterest runs in test mode.
describe("guideNote", () => {
  const NOTE =
    "Pinterest is reviewing Vibe Socials. Until the review finishes, Pins go to Pinterest's test area, where only the connected account sees them, and only photos can be pinned.";

  it("gives Pinterest the test-mode note when test mode is on", () => {
    expect(guideNote("pinterest", { pinterestTestMode: true })).toBe(NOTE);
  });

  it("gives Pinterest no note in live mode", () => {
    expect(guideNote("pinterest", { pinterestTestMode: false })).toBeUndefined();
  });

  it("gives every other platform its review note, test mode or not", () => {
    for (const platform of ALL_PLATFORMS.filter((p) => p !== "pinterest")) {
      expect(guideNote(platform, { pinterestTestMode: true }), platform).toBe(PLATFORM_GUIDES[platform].status);
      expect(guideNote(platform, { pinterestTestMode: false }), platform).toBe(PLATFORM_GUIDES[platform].status);
    }
  });
});
