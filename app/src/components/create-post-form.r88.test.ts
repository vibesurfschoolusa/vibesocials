import { describe, expect, it } from "vitest";

import type { Platform } from "@prisma/client";

import { composerPageView } from "./create-post-form";

const MB = 1024 * 1024;

function reasons(input: { mimeType: string; sizeBytes?: number; durationSec?: number | null; storyOnly?: boolean }) {
  const connected: Platform[] = ["instagram", "x", "linkedin", "facebook_page", "google_business_profile"];
  const view = composerPageView({
    pageState: "file",
    connected,
    deselected: new Set(),
    mimeType: input.mimeType,
    sizeBytes: input.sizeBytes ?? MB,
    durationSec: input.durationSec,
    sizeContext: { instagramStory: input.storyOnly ?? false, instagramStoryOnly: input.storyOnly ?? false },
    mode: "now",
    loading: false,
    triedSend: false,
  });
  return { view, by: Object.fromEntries(view.choices.map((c) => [c.platform, c.disabledReason])) as Record<Platform, string | null> };
}

// R88-P items 2, 4, 5 on Create: the platform is unticked with its reason.
describe("Create unticks what the platform would refuse or change", () => {
  it("a 6 MB GIF: X and Instagram unticked with their reasons", () => {
    const { view, by } = reasons({ mimeType: "image/gif", sizeBytes: 6 * MB });
    expect(by.x).toBe("X takes GIFs up to 5 MB from Vibe Socials. Make it smaller or post it as a video.");
    expect(by.instagram).toBe("Instagram doesn't play GIFs: it would post only the first frame. Post it as a video instead.");
    expect(view.selected).not.toContain("x");
    expect(view.selected).not.toContain("instagram");
  });

  it("a 4 MB GIF keeps X", () => {
    expect(reasons({ mimeType: "image/gif", sizeBytes: 4 * MB }).by.x).toBeNull();
  });

  it("a 31-second video: Google unticked; 30 seconds: ticked", () => {
    expect(reasons({ mimeType: "video/mp4", durationSec: 31 }).by.google_business_profile).toBe(
      "Google Business Profile takes videos up to 30 seconds.",
    );
    expect(reasons({ mimeType: "video/mp4", durationSec: 30 }).by.google_business_profile).toBeNull();
  });

  it("a 2-second video: the Reel and LinkedIn unticked", () => {
    const { by } = reasons({ mimeType: "video/mp4", durationSec: 2 });
    expect(by.instagram).toBe("Instagram Reels take videos from 3 seconds to 15 minutes.");
    expect(by.linkedin).toBe("LinkedIn takes videos from 3 seconds to 30 minutes.");
  });

  it("an unknown length leaves all ticked", () => {
    const { view } = reasons({ mimeType: "video/mp4", durationSec: null });
    expect(view.selected).toEqual(["instagram", "x", "linkedin", "facebook_page", "google_business_profile"]);
  });
});
