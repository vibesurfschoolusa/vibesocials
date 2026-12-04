import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { bulkRowNotes, rowPlatformsWithLimits } from "./bulkExtras";
import { BulkPostRow } from "./bulk-post-row";
import type { BulkRow } from "./bulk-posts-form";

const MB = 1024 * 1024;
const LONG = "word ".repeat(400).trim();
const feed = { instagram: false, facebook: false } as const;

// R88-P item 6: Add many says which platforms shorten a row's caption, by Create's rule.
describe("an Add many row's shortened line", () => {
  it("names the platforms that cut the caption", () => {
    const notes = bulkRowNotes({
      caption: LONG,
      mimeType: "image/jpeg",
      platforms: ["facebook_page", "x", "google_business_profile"],
      stories: feed,
    });
    expect(notes.shortened).toBe("Will be shortened for X and Google Business Profile.");
  });

  it("nothing when nothing is cut", () => {
    expect(
      bulkRowNotes({ caption: "Sunny day", mimeType: "image/jpeg", platforms: ["x", "google_business_profile"], stories: feed })
        .shortened,
    ).toBeNull();
  });

  it("counts the workspace footer, as the post is sent", () => {
    // YouTube keeps its footer whatever the length (captionFooter.ts), so the footer can tip it over.
    const caption = "a ".repeat(2495).trim(); // 4,989 bytes of YouTube's 5,000
    expect(bulkRowNotes({ caption, mimeType: "video/mp4", platforms: ["youtube"], stories: feed }).shortened).toBeNull();
    expect(
      bulkRowNotes({ caption, mimeType: "video/mp4", platforms: ["youtube"], stories: feed, footer: { defaultHashtags: "#surfschool #florida" } })
        .shortened,
    ).toBe("Will be shortened for YouTube.");
  });

  it("a Story only publishes no caption, so it is not named", () => {
    expect(
      bulkRowNotes({ caption: LONG, mimeType: "image/jpeg", platforms: ["x"], stories: { instagram: false, facebook: false } }).shortened,
    ).toBe("Will be shortened for X.");
    expect(
      bulkRowNotes({ caption: `${LONG} ${LONG}`, mimeType: "image/jpeg", platforms: ["google_business_profile", "instagram"], stories: { instagram: true, facebook: false } })
        .shortened,
    ).toBe("Will be shortened for Google Business Profile.");
    expect(
      bulkRowNotes({ caption: `${LONG} ${LONG}`, mimeType: "image/jpeg", platforms: ["google_business_profile", "instagram"], stories: { instagram: "both", facebook: false } })
        .shortened,
    ).toBe("Will be shortened for Instagram and Google Business Profile.");
  });
});

// R88-P item 1b on Add many.
describe("an Add many video wider than Instagram asks for", () => {
  it("3840 wide, Instagram chosen: the note", () => {
    expect(
      bulkRowNotes({ caption: "", mimeType: "video/mp4", videoWidth: 3840, platforms: ["instagram"], stories: feed }).width,
    ).toBe("Instagram asks for videos at most 1920 pixels wide. If Instagram refuses this one, export it at 1080p.");
  });

  it("1920 wide, or Instagram not chosen: none", () => {
    expect(bulkRowNotes({ caption: "", mimeType: "video/mp4", videoWidth: 1920, platforms: ["instagram"], stories: feed }).width).toBeNull();
    expect(bulkRowNotes({ caption: "", mimeType: "video/mp4", videoWidth: 3840, platforms: ["x"], stories: feed }).width).toBeNull();
  });
});

// R88-P items 2, 4, 5 on Add many: the same rule as Create.
describe("an Add many row's platforms", () => {
  const context = { stories: feed, pinterestTestMode: false };

  it("a 6 MB GIF skips X with its reason", () => {
    const { platforms, limitSkipped } = rowPlatformsWithLimits(["x", "facebook_page"], { mimeType: "image/gif", sizeBytes: 6 * MB }, context);
    expect(platforms).toEqual(["facebook_page"]);
    expect(limitSkipped).toEqual([
      { platform: "x", reason: "X takes GIFs up to 5 MB from Vibe Socials. Make it smaller or post it as a video." },
    ]);
  });

  it("a GIF skips Instagram", () => {
    const { platforms, skipped } = rowPlatformsWithLimits(["instagram", "facebook_page"], { mimeType: "image/gif", sizeBytes: MB }, context);
    expect(platforms).toEqual(["facebook_page"]);
    expect(skipped).toEqual(["instagram"]);
  });

  it("a 31-second video skips Google; an unknown length skips nothing", () => {
    const row = { mimeType: "video/mp4", sizeBytes: 10 * MB };
    expect(rowPlatformsWithLimits(["google_business_profile"], { ...row, durationSec: 31 }, context).limitSkipped).toEqual([
      { platform: "google_business_profile", reason: "Google Business Profile takes videos up to 30 seconds." },
    ]);
    expect(rowPlatformsWithLimits(["google_business_profile"], { ...row, durationSec: null }, context).platforms).toEqual([
      "google_business_profile",
    ]);
  });

  it("a Story-only Instagram row is not held to the Reel length", () => {
    const row = { mimeType: "video/mp4", sizeBytes: 10 * MB, durationSec: 2 };
    expect(rowPlatformsWithLimits(["instagram"], row, context).platforms).toEqual([]);
    expect(
      rowPlatformsWithLimits(["instagram"], row, { stories: { instagram: true, facebook: false }, pinterestTestMode: false }).platforms,
    ).toEqual(["instagram"]);
  });
});

function row(overrides: Partial<BulkRow> = {}): BulkRow {
  return {
    id: "r1",
    fileName: "a.jpg",
    mimeType: "image/jpeg",
    upload: "done",
    progress: null,
    uploadError: null,
    uploadErrorKind: null,
    blob: { url: "https://blob.example/a.jpg", filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    mediaItemId: null,
    caption: "Sunny day",
    captionStatus: "done",
    captionOverwrite: false,
    captionError: null,
    improving: false,
    improveError: null,
    altText: "",
    altTextAsked: false,
    altTextWriting: false,
    altTextError: null,
    durationSec: undefined,
    cover: { kind: "default" },
    when: "",
    whenSetByHand: false,
    postId: null,
    uncertain: false,
    uncertainMode: null,
    sending: false,
    result: null,
    sendError: null,
    thumbnail: null,
    ...overrides,
  };
}

const noop = () => {};

function render(notes: { shortened: string | null; width: string | null }) {
  return renderToStaticMarkup(
    createElement(BulkPostRow, {
      row: row(),
      index: 0,
      count: 1,
      skipped: [],
      locked: false,
      minWhen: "2026-12-04T10:00",
      storyRefusal: null,
      sendLine: null,
      coverOpen: false,
      notes,
      onConfirmInQueue: noop,
      onSendAgain: noop,
      onCaptionChange: noop,
      onAltTextChange: noop,
      onWhenChange: noop,
      onMove: noop,
      onRemove: noop,
      onRetry: noop,
      onWriteAgain: noop,
      onImprove: noop,
      onWriteDescription: noop,
      onCoverOpenChange: noop,
      onCoverChange: noop,
    }),
  );
}

describe("the row shows its notes", () => {
  it("the shortened line and the width note", () => {
    const html = render({ shortened: "Will be shortened for X.", width: "Instagram asks for videos at most 1920 pixels wide." });
    expect(html).toContain("Will be shortened for X.");
    expect(html).toContain("Instagram asks for videos at most 1920 pixels wide.");
  });

  it("nothing when there are none", () => {
    expect(render({ shortened: null, width: null })).not.toContain("Will be shortened");
  });
});
