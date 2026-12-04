import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@vercel/blob/client", () => ({ upload: vi.fn() }));
vi.mock("@/hooks/useConnections", () => ({
  useConnections: () => ({ connections: null, loading: true, error: null, reload: () => {} }),
}));

import type { Platform } from "@prisma/client";

import {
  BULK_CAPTION_TOO_LONG_MESSAGE,
  BULK_EMPTY_CAPTION_MESSAGE,
  BULK_NO_PLATFORMS_LIMIT_MESSAGE,
  BULK_NO_PLATFORMS_MESSAGE,
  refreshedFirstDay,
} from "@/lib/bulkPosts";
import { SCHEDULED_TIME_TOO_SOON_MESSAGE } from "@/lib/scheduling";
import { localTimeZoneLabel } from "@/lib/scheduling";

import { BulkPostsForm, BulkYoutubePrivacyOptions, NoPlatformConnectedLine, refusedPressesKept, rowLocalBlock, rowSendLine, type BulkBatchCheck } from "./bulk-posts-form";

const ORIGINAL_TZ = process.env.TZ;

// The markup React builds on a first render, in one time zone at one moment.
function firstRender(timeZone: string, isoNow: string): string {
  process.env.TZ = timeZone;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(isoNow));
  try {
    return renderToString(createElement(BulkPostsForm, { workspaceId: "ws_1" }));
  } finally {
    vi.useRealTimers();
  }
}

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ;
  else process.env.TZ = ORIGINAL_TZ;
});

// Go-live check 2026-11-11: React error #418 on every open of /posts/bulk. The
// server (UTC) and the browser (America/Chicago) printed different zone names
// and first days, so the browser's first render must not depend on either.
describe("BulkPostsForm — first render is the same on the server and in the browser", () => {
  // 03:30 UTC on the 12th is still the 11th in Chicago: the two "tomorrows" differ.
  const server = () => firstRender("UTC", "2026-11-12T03:30:00Z");
  const browser = () => firstRender("America/Chicago", "2026-11-12T03:35:00Z");

  it("renders the same markup whatever the zone and the clock", () => {
    expect(browser()).toBe(server());
  });

  it("prints no zone name and no date before mount", () => {
    const html = browser();
    expect(html).not.toContain("America/Chicago");
    expect(html).not.toContain("UTC");
    expect(html).not.toContain("2026-11-1");
  });

  it("after mount the browser's own zone and tomorrow are what fill the page", () => {
    process.env.TZ = "America/Chicago";
    expect(localTimeZoneLabel()).toBe("America/Chicago");
    // The mount fills the empty first day with the browser's tomorrow.
    expect(refreshedFirstDay({ firstDay: "", setByUser: false }, new Date("2026-11-12T03:35:00Z"))).toBe(
      "2026-11-12",
    );
  });
});

// 2026-11-14: a drop area like Media's instead of the browser's bare file control.
describe("Add many file picker", () => {
  it("keeps a real, visually hidden multi-file input inside a labelled drop area", () => {
    const html = firstRender("America/Chicago", "2026-11-14T10:00:00Z");
    expect(html).toMatch(/<input[^>]*id="bulk-files"[^>]*>/);
    const input = html.match(/<input[^>]*id="bulk-files"[^>]*>/)![0];
    expect(input).toContain('type="file"');
    expect(input).toContain('multiple=""');
    expect(input).toContain('accept="video/*,image/*"');
    expect(input).toMatch(/class="[^"]*\bsr-only\b/);
    expect(html).toMatch(/<label[^>]*for="bulk-files"[^>]*>Choose photos and videos<\/label>/);
    expect(html).toContain("or drag them here");
  });
});


// P1 fix 1: every batch control sits inside the one fieldset that sending disables.
describe("Add many batch card", () => {
  it("platforms and when are inside the batch fieldset; the file picker is not", () => {
    const html = firstRender("America/Chicago", "2026-11-14T10:00:00Z");
    const start = html.indexOf("data-bulk-batch-settings");
    expect(start).toBeGreaterThan(-1);
    expect(html.indexOf('id="bulk-files"')).toBeLessThan(start);
    for (const id of ["bulk-first-day", "bulk-time", "bulk-every"]) {
      expect(html.indexOf(`id="${id}"`)).toBeGreaterThan(start);
    }
    expect(html.indexOf("Post every row to")).toBeGreaterThan(start);
  });
});

// R20 publishing L1: no platform uses a post's location (YouTube deprecated
// recordingDetails' location fields; Instagram never sends a location_id).
describe("Add many: no Location field", () => {
  it("renders no Location field or place search", async () => {
    const html = firstRender("America/Chicago", "2026-11-14T10:00:00Z");
    expect(html).not.toContain('id="bulk-location"');
    expect(html).not.toContain("Location (optional)");
    expect(html).not.toContain("Start typing a location");
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("LocationAutocomplete");
    expect(source).not.toMatch(/\bsetLocation\b/);
  });
});

// P1 second review: typing a description replaces a failed "Write it for me"
// message instead of leaving it under the new text.
describe("photo description typing", () => {
  it("clears the description error when the person types", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");
    expect(source).toContain("updateRow(row.id, { altText, altTextError: null, ...(letGo ? { altTextWriting: false } : {}) });");
  });
});

// F7 (R1 M2): the switch sits on the page, on unless this browser turned it off.
describe("Add many: Write captions with AI", () => {
  it("renders a labelled switch, on by default", () => {
    const html = firstRender("America/Chicago", "2026-11-14T10:00:00Z");
    const input = html.match(/<input[^>]*id="bulk-ai-captions"[^>]*>/)?.[0];
    expect(input).toBeDefined();
    expect(input).toContain('type="checkbox"');
    expect(input).toContain('checked=""');
    expect(html).toMatch(/<label[^>]*for="bulk-ai-captions"[^>]*>Write captions with AI<\/label>/);
  });

  it("the caption step sends nothing to the AI while it is off", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");
    expect(source).toContain("{ ai: aiCaptionsRef }");
  });
});

// R11-client-journey L2: only the owner can connect, so a member is not sent to Settings.
describe("NoPlatformConnectedLine", () => {
  it("owner: connect one in Settings", () => {
    const html = renderToString(createElement(NoPlatformConnectedLine, { isMember: false }));
    expect(html).toContain("Connect one in Settings");
    expect(html).toContain('href="/settings#connections"');
  });

  it("member: the owner can connect, no link", () => {
    const html = renderToString(createElement(NoPlatformConnectedLine, { isMember: true }));
    expect(html).toContain("No platform here is connected yet. The workspace owner can connect accounts for this workspace.");
    expect(html).not.toContain("<a");
  });

  // R12-new-customer L3: TikTok is never offered here, so with only TikTok
  // connected "no platform is connected" was untrue.
  it("owner, only TikTok connected: says TikTok is left out, then connect one in Settings", () => {
    const html = renderToString(createElement(NoPlatformConnectedLine, { isMember: false, onlyTikTok: true })).replace(
      /<!-- -->/g,
      "",
    );
    expect(html).toContain("Add many posts to every platform except TikTok, and none of those is connected yet.");
    expect(html).not.toContain("No platform here is connected yet.");
    expect(html).toContain('href="/settings#connections"');
  });

  it("member, only TikTok connected: says TikTok is left out and who can connect", () => {
    const html = renderToString(createElement(NoPlatformConnectedLine, { isMember: true, onlyTikTok: true }));
    expect(html).toContain(
      "Add many posts to every platform except TikTok, and none of those is connected yet. The workspace owner can connect accounts for this workspace.",
    );
    expect(html).not.toContain("<a");
  });
});

describe("Add many, which line it shows with nothing to offer", () => {
  it("passes whether a connected TikTok is the only reason the list is empty", () => {
    const source = readFileSync(path.join(__dirname, "bulk-posts-form.tsx"), "utf8");
    expect(source).toContain("<NoPlatformConnectedLine isMember={isMember} onlyTikTok={tiktokConnected} />");
    expect(source).toMatch(/const tiktokConnected = [^;]*c\.platform === "tiktok" && c\.connected/);
  });

  it("uses the shared posting-times prompt, which knows a member", () => {
    const source = readFileSync(path.join(__dirname, "bulk-posts-form.tsx"), "utf8");
    expect(source).toContain("<SetPostingTimesPrompt isMember={isMember} />");
    expect(source).not.toContain("Set your posting times");
  });
});

// R26 LL3 item 5: the send button that is working keeps keyboard focus
// (Button's loading ignores the press); the other one waits, disabled.
describe("Schedule all and Save all as drafts while sending", () => {
  const source = readFileSync(path.join(__dirname, "bulk-posts-form.tsx"), "utf8");
  it.each(["schedule", "draft"])("the %s button is loading, not disabled", (mode) => {
    const other = mode === "schedule" ? "draft" : "schedule";
    expect(source).toContain(
      `disabled={busy || sendingMode === "${other}" || selectedPlatforms.length === 0}\n            loading={sendingMode === "${mode}"}`,
    );
  });
});

// R27 pages L9: "Every post is created." goes into a status region that is on
// the page from the first render.
describe("Add many: the all-created line", () => {
  const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");

  it("is a region that is always rendered, filled when done", () => {
    expect(source).toMatch(/<div role="status" className="empty:sr-only">\s*\{done \? \(\s*<Alert variant="success" role=\{undefined\} title="Every post is created\."/);
    expect(source).not.toMatch(/\{done \? \(\s*<Alert variant="success" title="Every post is created\."/);
  });
});

// R27 MM4 item 8: the last row created removes "Schedule all"; focus goes to Open the Queue.
describe("Add many: focus when the last row is created", () => {
  const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");

  it("the finish buttons pass themselves; the last created row moves focus to Open the Queue", () => {
    expect(source).toContain('onClick={(event) => void finish("schedule", event.currentTarget)}');
    expect(source).toContain('onClick={(event) => void finish("draft", event.currentTarget)}');
    expect(source).toMatch(/if \(rowsRef\.current\.every\(\(r\) => r\.id === id \|\| r\.postId !== null\)\) focusAfterPress\(pressed, \(\) => queueLinkRef\.current\);\s*updateRow\(id, \{\s*sending: false,/);
    expect(source).toMatch(/<Link ref=\{queueLinkRef\} href="\/queue"/);
  });
});

// R33 pages L7: a row's Schedule all refusal stayed after the batch setting it
// named was fixed (Story switched to Feed, the Google button link mended). As
// on Create (pressRefusalLine), the row keeps that its press refused and the
// clock then; the line is the live check, so it goes once the check passes.
describe("Add many: a row's refusal shows only while the row still refuses", () => {
  const at = new Date(2026, 10, 20, 10, 0).getTime();
  const video = {
    id: "r1",
    mimeType: "video/mp4",
    durationSec: 80,
    blob: { url: "https://blob.example/a.mp4", filename: "a.mp4", mimeType: "video/mp4", sizeBytes: 10 },
    caption: "Sunday session",
    when: "2026-11-21T10:00",
    sendError: null,
  };
  const press = { mode: "schedule" as const, at };
  const photo = { ...video, mimeType: "image/jpeg", durationSec: undefined };
  const story = "Instagram Stories take videos up to 60 seconds. This one is 80 seconds.";
  const feed = { instagram: false, facebook: false };
  const batch = (over: Partial<BulkBatchCheck> = {}): BulkBatchCheck => ({
    selectedPlatforms: ["instagram"] as Platform[],
    stories: { instagram: true, facebook: false },
    googleError: null,
    ...over,
  });

  it("Story to Feed: the line goes", () => {
    expect(rowSendLine(video, press, batch())).toBe(story);
    expect(rowSendLine(video, press, batch({ stories: feed }))).toBeNull();
  });

  it("platform removed: the line goes when the Story platform is unticked", () => {
    expect(rowSendLine(video, press, batch({ selectedPlatforms: ["facebook_page"] as Platform[] }))).toBeNull();
  });

  it("Google link fixed: the line goes", () => {
    const google = batch({ selectedPlatforms: ["google_business_profile"] as Platform[], stories: feed });
    expect(rowSendLine(photo, press, { ...google, googleError: "Enter a link that starts with https://." })).toBe(
      "Enter a link that starts with https://.",
    );
    expect(rowSendLine(photo, press, google)).toBeNull();
  });

  it("the same refusal on a second press, and a different one, are what the row says now", () => {
    expect(rowSendLine(video, { mode: "schedule", at: at + 5_000 }, batch())).toBe(story);
    expect(rowSendLine({ ...video, caption: " " }, press, batch())).toBe(BULK_EMPTY_CAPTION_MESSAGE);
    // The time is judged against the clock at the press.
    expect(rowSendLine({ ...video, when: "2026-11-20T10:00" }, press, batch({ stories: feed }))).toBe(SCHEDULED_TIME_TOO_SOON_MESSAGE);
  });

  it("a row that was not refused, or was refused by the server, shows that as it is", () => {
    expect(rowSendLine(video, undefined, batch())).toBeNull();
    expect(rowSendLine({ ...video, sendError: "Instagram refused it." }, undefined, batch({ stories: feed }))).toBe(
      "Instagram refused it.",
    );
  });

  it("once a row's check passes its press is dropped, so a later failing edit waits for the next press", () => {
    const presses = new Map([["r1", press], ["r2", press]]);
    const rows = [video, { ...video, id: "r2", caption: "" }];
    const kept = refusedPressesKept(presses, rows, batch({ stories: feed }));
    expect([...kept.keys()]).toEqual(["r2"]);
    // Nothing to drop: the same map, so the page does not render again.
    expect(refusedPressesKept(presses, rows, batch())).toBe(presses);
  });

  it("Schedule all stores the press and the row shows the live line", () => {
    const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");
    expect(source).toContain("const block = rowLocalBlock(row, mode, pressedAt, batchCheck);");
    expect(source).toMatch(/if \(block\) \{\s*refused\.set\(row\.id, \{ mode, at: pressedAt\.getTime\(\) \}\);\s*updateRow\(row\.id, \{ sendError: null \}\);/);
    expect(source).toContain("setRefusedPresses(refused);");
    expect(source).toContain("const keptPresses = refusedPressesKept(refusedPresses, rows, batchCheck);\n  if (keptPresses !== refusedPresses) setRefusedPresses(keptPresses);");
    expect(source).toContain("sendLine={rowSendLine(row, refusedPresses.get(row.id), batchCheck)}");
    const rowSource = readFileSync(new URL("./bulk-post-row.tsx", import.meta.url), "utf8");
    expect(rowSource).toContain('{sendLine ? <Alert variant="danger">{sendLine}</Alert> : null}');
    expect(rowSource).not.toContain("row.sendError");
  });
});

// R52 pages-a L3, publishing-flow L1: a caption over the cap got the route's
// 400 naming a code field. The row now refuses it before sending.
describe("Add many: rowLocalBlock and the caption's length", () => {
  const at = new Date(2026, 10, 20, 10, 0);
  const row = (caption: string) => ({
    mimeType: "image/jpeg",
    durationSec: undefined,
    blob: { url: "https://blob.example/a.jpg", filename: "a.jpg", mimeType: "image/jpeg", sizeBytes: 10 },
    caption,
    when: "2026-11-21T10:00",
  });
  const batch: BulkBatchCheck = { selectedPlatforms: ["x"] as Platform[], stories: { instagram: false, facebook: false }, googleError: null };

  it("over the cap: refused with the plain sentence", () => {
    expect(BULK_CAPTION_TOO_LONG_MESSAGE).toBe("This caption is too long: keep it to 10,000 characters.");
    expect(rowLocalBlock(row("a".repeat(10_001)), "schedule", at, batch)).toBe(BULK_CAPTION_TOO_LONG_MESSAGE);
    expect(rowLocalBlock(row("a".repeat(10_001)), "draft", at, batch)).toBe(BULK_CAPTION_TOO_LONG_MESSAGE);
  });

  it("at the cap: goes", () => {
    expect(rowLocalBlock(row("a".repeat(10_000)), "schedule", at, batch)).toBeNull();
  });

  it("under the cap: goes", () => {
    expect(rowLocalBlock(row("Sunday session"), "schedule", at, batch)).toBeNull();
  });

  // R52 fix review L1: the counter's alert under the box already says it, so
  // the row's line does not say it a second time.
  const press = { mode: "schedule" as const, at: at.getTime() };
  const long = "a".repeat(10_001);

  it("length the only block: the row is held, and its line is empty", () => {
    expect(rowSendLine({ ...row(long), sendError: null }, press, batch)).toBeNull();
    // Still held: the press stays refused until the caption is shortened.
    const held = refusedPressesKept(new Map([["r1", press]]), [{ ...row(long), id: "r1" }], batch);
    expect(held.has("r1")).toBe(true);
  });

  it("length and another block: the line names the other block", () => {
    const soon = { ...row(long), when: "2026-11-20T10:00", sendError: null };
    expect(rowLocalBlock(soon, "schedule", at, batch)).toBe(SCHEDULED_TIME_TOO_SOON_MESSAGE);
    expect(rowSendLine(soon, press, batch)).toBe(SCHEDULED_TIME_TOO_SOON_MESSAGE);
    const noPlatform = { ...row(long), sendError: null };
    expect(rowSendLine(noPlatform, press, { ...batch, selectedPlatforms: ["youtube"] as Platform[] })).not.toBeNull();
    expect(rowSendLine(noPlatform, press, { ...batch, selectedPlatforms: ["youtube"] as Platform[] })).not.toBe(BULK_CAPTION_TOO_LONG_MESSAGE);
  });
});

// R56 pages-a L2: Add many's YouTube privacy options come from the same map as
// Create's select and the Queue card, with the same values and texts as before.
describe("BulkYoutubePrivacyOptions", () => {
  it("lists Public, Unlisted and Private with the stored values", () => {
    const html = renderToString(createElement("select", null, createElement(BulkYoutubePrivacyOptions)));
    expect(html).toBe(
      '<select><option value="public">Public</option><option value="unlisted">Unlisted</option><option value="private">Private</option></select>',
    );
  });
});

// R73-C A: a row whose only chosen platform would refuse its file at publish
// time (Pinterest's test mode, a size limit) is not sent; with the platform
// able to take it, it goes. The request's platforms come from the same rule.
describe("Add many: rowLocalBlock and the size and mode rule", () => {
  const at = new Date(2026, 10, 20, 10, 0);
  const videoRow = (sizeBytes: number) => ({
    mimeType: "video/mp4",
    durationSec: 20,
    blob: { url: "https://blob.example/a.mp4", filename: "a.mp4", mimeType: "video/mp4", sizeBytes },
    caption: "Sunday session",
    when: "2026-11-21T10:00",
  });
  const batch = (selected: Platform[], pinterestTestMode: boolean): BulkBatchCheck => ({
    selectedPlatforms: selected,
    stories: { instagram: false, facebook: false },
    googleError: null,
    pinterestTestMode,
  });

  it("Pinterest alone in test mode: a video is held; live, it goes", () => {
    expect(rowLocalBlock(videoRow(1000), "schedule", at, batch(["pinterest"], true))).not.toBeNull();
    expect(rowLocalBlock(videoRow(1000), "schedule", at, batch(["pinterest"], false))).toBeNull();
  });

  it("Google alone: an 80 MB video is held, a 70 MB one goes", () => {
    expect(rowLocalBlock(videoRow(80 * 1024 * 1024), "schedule", at, batch(["google_business_profile"], false))).not.toBeNull();
    expect(rowLocalBlock(videoRow(70 * 1024 * 1024), "schedule", at, batch(["google_business_profile"], false))).toBeNull();
  });

  // R73-C fix round 1: every chosen platform skipped for size or mode is not "this kind of file".
  const MiB = 1024 * 1024;
  it("only Google and a 90 MB video: the can-take sentence", () => {
    expect(rowLocalBlock(videoRow(90 * MiB), "schedule", at, batch(["google_business_profile"], false))).toBe(
      BULK_NO_PLATFORMS_LIMIT_MESSAGE,
    );
  });

  it("only Pinterest in test mode and a video: the can-take sentence", () => {
    expect(rowLocalBlock(videoRow(1000), "schedule", at, batch(["pinterest"], true))).toBe(BULK_NO_PLATFORMS_LIMIT_MESSAGE);
  });

  it("a format-only refusal keeps the kind-of-file sentence", () => {
    expect(rowLocalBlock(videoRow(1000), "schedule", at, batch(["x"], false))).toBeNull();
    const photo = { ...videoRow(1000), mimeType: "image/jpeg" };
    expect(rowLocalBlock(photo, "schedule", at, batch(["youtube"], false))).toBe(BULK_NO_PLATFORMS_MESSAGE);
  });

  it("a mix of format and size refusals: the can-take sentence", () => {
    const webm = { ...videoRow(90 * MiB), mimeType: "video/webm" };
    expect(rowLocalBlock(webm, "schedule", at, batch(["instagram", "google_business_profile"], false))).toBe(
      BULK_NO_PLATFORMS_LIMIT_MESSAGE,
    );
  });

  it("one platform left: unchanged, the row goes", () => {
    expect(rowLocalBlock(videoRow(90 * MiB), "schedule", at, batch(["google_business_profile", "linkedin"], false))).toBeNull();
  });

  it("the row and the request read the same rule", () => {
    const source = readFileSync(new URL("./bulk-posts-form.tsx", import.meta.url), "utf8");
    expect(source).not.toContain("platformsForRow(");
    expect(source).toContain("limitSkipped={rowTargets(row, batchCheck).limitSkipped}");
    expect(source).toContain("const platformsOf = (row: BulkRow) => rowTargets(row, batchCheck).platforms;");
  });
});
