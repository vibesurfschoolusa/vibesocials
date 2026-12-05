import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Platform } from "@prisma/client";

/**
 * R88-A: the guide notes, /help's note and the dashboard's first step read
 * lib/platformApproval.ts. Here its list is flipped, as the owner's one-line
 * change does when a platform approves the app.
 */
const h = vi.hoisted(() => ({ reviewing: ["linkedin", "tiktok"] as string[] }));

vi.mock("@/lib/platformApproval", () => ({
  appReviewOpen: (platform: string, mode?: { pinterestTestMode: boolean }) =>
    platform === "pinterest" ? (mode?.pinterestTestMode ?? true) : h.reviewing.includes(platform),
}));

async function load() {
  vi.resetModules();
  return import("./platformGuides");
}

const OFFERED: Platform[] = ["tiktok", "youtube", "linkedin", "x", "pinterest"];

beforeEach(() => {
  h.reviewing = ["linkedin", "tiktok"];
});

describe("TikTok approves the app", () => {
  it("its guide note, its /help note and its absence from the first step all follow", async () => {
    const before = await load();
    expect(before.PLATFORM_GUIDES.tiktok.status).toMatch(/^TikTok is reviewing Vibe Socials\./);
    expect(before.guideNote("tiktok", { pinterestTestMode: false })).toMatch(/^TikTok is reviewing/);
    expect(before.readyToConnectSentence(OFFERED, { pinterestTestMode: true })).toBe(
      "YouTube and X connect right away today; the others are explained in the",
    );

    h.reviewing = ["linkedin"];
    const after = await load();
    expect(after.PLATFORM_GUIDES.tiktok.status).toBeUndefined();
    expect(after.guideNote("tiktok", { pinterestTestMode: false })).toBeUndefined();
    expect(after.readyToConnectSentence(OFFERED, { pinterestTestMode: true })).toBe(
      "TikTok, YouTube and X connect right away today; the others are explained in the",
    );
    expect(after.PLATFORM_GUIDES.linkedin.status).toMatch(/^LinkedIn is reviewing Vibe Socials\./);
  });
});

// R96-O item 5: TikTok's refusal tells people to set their account to private,
// so /help says how, while the review lasts.
describe("TikTok's /help note while it reviews", () => {
  it("says how to make a TikTok account private", async () => {
    const guides = await load();
    expect(guides.PLATFORM_GUIDES.tiktok.status).toBe(
      "TikTok is reviewing Vibe Socials. Until the review finishes, posts can only go to TikTok accounts that are set to private. To make yours private, open the TikTok app, go to Profile, then Menu, then Settings and privacy, then Privacy, and turn on Private account.",
    );
  });
});

describe("LinkedIn approves the app", () => {
  it("its guide note goes and the first step names it", async () => {
    h.reviewing = ["tiktok"];
    const guides = await load();
    expect(guides.PLATFORM_GUIDES.linkedin.status).toBeUndefined();
    expect(guides.guideNote("linkedin", { pinterestTestMode: false })).toBeUndefined();
    expect(guides.readyToConnectSentence(OFFERED, { pinterestTestMode: true })).toBe(
      "YouTube, X and LinkedIn connect right away today; the others are explained in the",
    );
  });
});

describe("Pinterest approves the app (test mode off)", () => {
  it("the first step names Pinterest once its mode is known to be live", async () => {
    const guides = await load();
    expect(guides.readyToConnectSentence(OFFERED, { pinterestTestMode: false })).toBe(
      "YouTube, X and Pinterest connect right away today; the others are explained in the",
    );
    expect(guides.readyToConnectSentence(OFFERED, { pinterestTestMode: true })).toBe(
      "YouTube and X connect right away today; the others are explained in the",
    );
  });

  it("a caller that cannot know the mode never promises Pinterest", async () => {
    const guides = await load();
    expect(guides.readyToConnectSentence(OFFERED)).toBe("YouTube and X connect right away today; the others are explained in the");
  });
});
