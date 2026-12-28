import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import type { Platform } from "@prisma/client";
import type { AutoFillSettingsAnswer } from "@/server/autoFill/settingsAnswer";

import {
  AutoFillForm,
  autoFillUnsaved,
  AUTO_FILL_SAVE_FIRST_SENTENCE,
  autoFillSaveBody,
  fillNowRequest,
  lastFillLine,
  saveAutoFill,
  timeZoneLine,
} from "./auto-fill-form";

const ANSWER: AutoFillSettingsAnswer = {
  enabled: false,
  platforms: ["instagram", "facebook_page", "google_business_profile", "youtube"],
  includeChildren: false,
  picturePosts: false,
  brandColor: null,
  hasLogo: false,
  timeZone: null,
  postingTimes: 3,
  usablePlatforms: ["instagram", "facebook_page", "youtube"],
  stoppedBecauseOwnerLeft: false,
  lastRun: null,
};

function html(answer: Partial<AutoFillSettingsAnswer> = {}, role: "owner" | "member" = "owner") {
  return renderToStaticMarkup(
    createElement(AutoFillForm, { workspaceId: "ws-1", role, initial: { ...ANSWER, ...answer } }),
  );
}

// Static markup escapes apostrophes; compare on the unescaped text.
const text = (markup: string) => markup.replace(/&#x27;/g, "'").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the weekly auto-fill card", () => {
  it("says what it does and draws each row", () => {
    const page = text(html());
    expect(page).toContain(
      "Every Thursday, Vibe Socials picks the best new photos and videos, writes their captions and schedules them into next week's posting times. Photos of the same session can go out together in one post.",
    );
    expect(page).toContain("Posting times");
    expect(page).toContain("3 a week");
    expect(page).toContain("Time zone");
    expect(page).toContain("Posts go to");
    expect(page).toContain("TikTok is not offered: TikTok asks you to choose each post's settings yourself.");
    expect(page).toContain("Children");
    expect(page).toContain("Leave out photos and videos that may show a child");
    // 2026-12-23: not every business takes bookings, so the reason is the consent itself.
    expect(page).toContain("Include them: we have the parents' consent to post them");
    expect(page).not.toContain("booking form");
    expect(page).toContain("Uses");
    expect(page).toContain("Photos and videos added in the last 60 days that have not been posted.");
    expect(html()).toContain('href="#posting-times"');
  });

  it("offers a checkbox per offered platform, with the default ones ticked, and never TikTok", () => {
    const markup = html();
    expect((markup.match(/type="checkbox"/g) ?? []).length).toBe(7);
    expect(markup).not.toMatch(/TikTok<\/span>/);
    expect(markup).toMatch(/checked=""[^>]*value="instagram"/);
    expect(markup).not.toMatch(/checked=""[^>]*value="x"/);
  });

  it("marks a platform that is not connected", () => {
    const page = text(html());
    // google_business_profile and x, linkedin, pinterest are not in usablePlatforms
    expect(page).toContain("Google Business Profile (not connected)");
    expect(page).not.toContain("Instagram (not connected)");
  });

  it("says Google is left out until its business location is chosen", () => {
    const page = text(html({ googleNeedsLocation: true }));
    expect(page).toContain("Google Business Profile (left out until an owner chooses its business location under Connections)");
    expect(page).toContain("Pinterest (not connected)");
  });

  it("with no posting times says to add them first", () => {
    expect(text(html({ postingTimes: 0 }))).toContain("Add posting times first.");
  });

  it("defaults the children choice to leave out", () => {
    expect(html()).toMatch(/checked=""[^>]*value="leave"/);
    expect(html({ includeChildren: true })).toMatch(/checked=""[^>]*value="include"/);
  });

  it("shows On or Off and Fill now only when on", () => {
    expect(text(html())).not.toContain("Fill the next 7 days now");
    const on = text(html({ enabled: true, timeZone: "America/New_York" }));
    expect(on).toContain("Fill the next 7 days now");
    expect(on).toContain("On");
  });

  it("owner left: says so and offers no Fill now", () => {
    const page = text(html({ enabled: true, stoppedBecauseOwnerLeft: true }));
    expect(page).toContain(
      "Auto-fill stopped: the owner who turned it on is no longer an owner. Turn it on again to restart it.",
    );
    expect(page).not.toContain("Fill the next 7 days now");
  });

  it("a member sees it read-only", () => {
    const markup = html({ enabled: true }, "member");
    const page = text(markup);
    expect(page).toContain("Only an owner can change weekly auto-fill.");
    expect(page).not.toContain("Fill the next 7 days now");
    expect(markup).not.toContain("Save");
    expect(markup).toMatch(/type="checkbox"[^>]*disabled/);
  });

  it("paused by plan: tells the owner and keeps Off reachable", () => {
    const page = text(html({ enabled: true, pausedByPlan: true }));
    expect(page).toContain("Weekly auto-fill is part of the Growth and Pro plans. See Settings, Plan.");
  });

  it("shows the last-run line only for a done or failed run", () => {
    const at = "2026-12-12T14:00:00.000Z";
    expect(lastFillLine({ kind: "week", status: "done", postsBooked: 1, at })).toMatch(/^Last fill: 1 post booked, December 1[12], 2026\.$/);
    expect(lastFillLine({ kind: "week", status: "done", postsBooked: 4, at })).toMatch(/^Last fill: 4 posts booked, /);
    expect(lastFillLine({ kind: "now", status: "failed", postsBooked: 0, at })).toBe(
      "The last fill didn't work. Try Fill the next 7 days now.",
    );
    expect(lastFillLine({ kind: "now", status: "started", postsBooked: 0, at })).toBeNull();
    expect(lastFillLine(null)).toBeNull();
  });
});

describe("the time zone row", () => {
  it("adds (yours) when it matches the browser, or when none is stored", () => {
    expect(timeZoneLine("America/New_York", "America/New_York")).toBe("America/New_York (yours)");
    expect(timeZoneLine("Europe/Berlin", "America/New_York")).toBe("Europe/Berlin");
    expect(timeZoneLine(null, "America/New_York")).toBe("America/New_York (yours)");
  });
});

describe("saving", () => {
  const form = { platforms: ["instagram", "x"] as const, includeChildren: true };

  it("turning on sends the browser's zone and the ticked platforms", () => {
    expect(
      autoFillSaveBody({ ...ANSWER, timeZone: "Europe/Berlin" }, { enabled: true, platforms: [...form.platforms], includeChildren: true }, "America/New_York"),
    ).toEqual({ enabled: true, platforms: ["instagram", "x"], includeChildren: true, timeZone: "America/New_York" });
  });

  it("another save keeps the stored zone, or the browser's when none is stored", () => {
    const on = { ...ANSWER, enabled: true };
    const edit = { enabled: true, platforms: ["instagram" as const], includeChildren: false };
    expect(autoFillSaveBody({ ...on, timeZone: "Europe/Berlin" }, edit, "America/New_York").timeZone).toBe("Europe/Berlin");
    expect(autoFillSaveBody({ ...on, timeZone: null }, edit, "America/New_York").timeZone).toBe("America/New_York");
  });

  it("PUTs the workspace and the body, and returns the new answer", async () => {
    const answer = { ...ANSWER, enabled: true };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
    const body = { enabled: true, platforms: ["instagram" as const], includeChildren: false, timeZone: "America/New_York" };
    const result = await saveAutoFill("ws-1", body, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, answer });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/auto-fill");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ workspaceId: "ws-1", ...body });
  });

  it("shows the route's error", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "Add at least one posting time first (Settings, Posting times)." }), { status: 400, headers: { "content-type": "application/json" } }));
    const result = await saveAutoFill("ws-1", { enabled: true, platforms: ["instagram"], includeChildren: false, timeZone: "UTC" }, fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: false, error: "Add at least one posting time first (Settings, Posting times)." });
  });

  it("a lost answer says it may have been saved", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const result = await saveAutoFill("ws-1", { enabled: false, platforms: [], includeChildren: false, timeZone: "UTC" }, fetchImpl as unknown as typeof fetch);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toContain("may have been saved");
  });
});

describe("Fill the next 7 days now", () => {
  it("shows the route's message", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ ok: true, message: "Filling started." }), { status: 202, headers: { "content-type": "application/json" } }));
    const result = await fillNowRequest("ws-1", fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ ok: true, text: "Filling started." });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/auto-fill/fill-now");
    expect(JSON.parse(init.body as string)).toEqual({ workspaceId: "ws-1" });
  });

  it("shows the route's error", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "Turn auto-fill on first." }), { status: 409, headers: { "content-type": "application/json" } }));
    expect(await fillNowRequest("ws-1", fetchImpl as unknown as typeof fetch)).toEqual({ ok: false, text: "Turn auto-fill on first." });
  });
});

describe("unsaved edits", () => {
  const saved = { platforms: ["instagram", "youtube"] as Platform[], includeChildren: false };

  it("unticking a platform is unsaved", () => {
    expect(autoFillUnsaved(saved, { platforms: ["instagram"], includeChildren: false })).toBe(true);
  });
  it("the same set in another order is not", () => {
    expect(autoFillUnsaved(saved, { platforms: ["youtube", "instagram"], includeChildren: false })).toBe(false);
  });
  it("changing Children is unsaved", () => {
    expect(autoFillUnsaved(saved, { platforms: ["instagram", "youtube"], includeChildren: true })).toBe(true);
  });
  it("after a save, the new answer is the baseline", () => {
    const answer = { platforms: ["instagram"] as Platform[], includeChildren: true };
    expect(autoFillUnsaved(answer, { platforms: ["instagram"], includeChildren: true })).toBe(false);
  });
  it("a freshly loaded card has no warning and Fill now is enabled", () => {
    const markup = html({ enabled: true });
    expect(text(markup)).not.toContain(AUTO_FILL_SAVE_FIRST_SENTENCE);
    expect(markup).not.toMatch(/<button[^>]*disabled=""[^>]*>Fill the next 7 days now/);
  });
});
