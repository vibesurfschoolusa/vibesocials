import { describe, expect, it } from "vitest";
import {
  AUTO_FILL_DEFAULT_PLATFORMS,
  AUTO_FILL_OFFERED_PLATFORMS,
  fillNowPeriod,
  freeAutoFillTimes,
  isUsableTimeZone,
  parseAutoFillSettings,
  parsePictureSettings,
  weekToFill,
  zonedWallTimeToUtc,
} from "./autoFill";

const CHI = "America/Chicago";
const iso = (d: Date) => d.toISOString();

describe("isUsableTimeZone", () => {
  it("accepts real zones and refuses everything else", () => {
    expect(isUsableTimeZone(CHI)).toBe(true);
    expect(isUsableTimeZone("Mars/Base")).toBe(false);
    expect(isUsableTimeZone("")).toBe(false);
    expect(isUsableTimeZone(42)).toBe(false);
    expect(isUsableTimeZone(undefined)).toBe(false);
  });
});

describe("zonedWallTimeToUtc", () => {
  it("reads a winter time as CST", () => {
    expect(iso(zonedWallTimeToUtc({ year: 2026, month: 3, day: 7, hour: 9, minute: 0 }, CHI))).toBe(
      "2026-03-07T15:00:00.000Z",
    );
  });
  it("reads a summer time as CDT", () => {
    expect(iso(zonedWallTimeToUtc({ year: 2026, month: 3, day: 8, hour: 9, minute: 0 }, CHI))).toBe(
      "2026-03-08T14:00:00.000Z",
    );
  });
  it("moves a time in the spring gap one gap later", () => {
    expect(iso(zonedWallTimeToUtc({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, CHI))).toBe(
      "2026-03-08T08:30:00.000Z",
    );
  });
  it("takes the first of two matching times in the autumn overlap", () => {
    expect(iso(zonedWallTimeToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, CHI))).toBe(
      "2026-11-01T06:30:00.000Z",
    );
  });
  it("moves a spring-gap time after the gap in zones east of UTC", () => {
    const at = (zone: string, y: number, m: number, d: number) =>
      iso(zonedWallTimeToUtc({ year: y, month: m, day: d, hour: 2, minute: 30 }, zone));
    // 03:30 CEST, not 01:30 CET an hour early.
    expect(at("Europe/Berlin", 2026, 3, 29)).toBe("2026-03-29T01:30:00.000Z");
    // 03:30 AEDT.
    expect(at("Australia/Sydney", 2026, 10, 4)).toBe("2026-10-03T16:30:00.000Z");
  });
  it("takes the first of two matching times in the autumn overlap east of UTC", () => {
    const at = (zone: string, y: number, m: number, d: number) =>
      iso(zonedWallTimeToUtc({ year: y, month: m, day: d, hour: 2, minute: 30 }, zone));
    // 02:30 CEST, not the later 02:30 CET.
    expect(at("Europe/Berlin", 2026, 10, 25)).toBe("2026-10-25T00:30:00.000Z");
    // 02:30 AEDT, not the later 02:30 AEST.
    expect(at("Australia/Sydney", 2026, 4, 5)).toBe("2026-04-04T15:30:00.000Z");
  });
  it("works for a zone east of UTC", () => {
    expect(
      iso(zonedWallTimeToUtc({ year: 2026, month: 12, day: 22, hour: 9, minute: 0 }, "Europe/Berlin")),
    ).toBe("2026-12-22T08:00:00.000Z");
  });
});

describe("weekToFill", () => {
  it("fills next week from Thursday", () => {
    const week = weekToFill(new Date("2026-12-17T15:00:00Z"), CHI);
    expect(week && { key: week.weekKey, start: iso(week.start), end: iso(week.end) }).toEqual({
      key: "2026-12-21",
      start: "2026-12-21T06:00:00.000Z",
      end: "2026-12-28T06:00:00.000Z",
    });
  });
  it("does nothing on Wednesday", () => {
    expect(weekToFill(new Date("2026-12-16T15:00:00Z"), CHI)).toBeNull();
  });
  it("fills on Sunday", () => {
    expect(weekToFill(new Date("2026-12-20T15:00:00Z"), CHI)?.weekKey).toBe("2026-12-21");
  });
  it("uses the local day, not the UTC day", () => {
    expect(weekToFill(new Date("2026-12-21T03:00:00Z"), CHI)?.weekKey).toBe("2026-12-21");
  });
});

describe("fillNowPeriod", () => {
  it("runs from 12 hours to 7 days from now", () => {
    const now = new Date("2026-12-17T15:00:00Z");
    const p = fillNowPeriod(now);
    expect(iso(p.start)).toBe("2026-12-18T03:00:00.000Z");
    expect(iso(p.end)).toBe("2026-12-24T15:00:00.000Z");
  });
});

describe("freeAutoFillTimes", () => {
  const slots = [
    { day: 2, time: "09:00" },
    { day: 4, time: "09:00" },
    { day: 6, time: "10:00" },
  ];
  const now = new Date("2026-12-17T15:00:00Z");
  const period = weekToFill(now, CHI)!;

  it("lists each slot's local time inside the period, ascending", () => {
    expect(freeAutoFillTimes(slots, [], period, CHI, now).map(iso)).toEqual([
      "2026-12-22T15:00:00.000Z",
      "2026-12-24T15:00:00.000Z",
      "2026-12-26T16:00:00.000Z",
    ]);
  });
  it("leaves out a time a post already holds", () => {
    const taken = [new Date("2026-12-24T15:03:00Z")];
    expect(freeAutoFillTimes(slots, taken, period, CHI, now).map(iso)).toEqual([
      "2026-12-22T15:00:00.000Z",
      "2026-12-26T16:00:00.000Z",
    ]);
  });
  it("leaves out a time less than 10 minutes ahead", () => {
    const soon = new Date("2026-12-22T14:55:00Z");
    const p = { start: new Date("2026-12-22T15:00:00Z"), end: period.end };
    expect(freeAutoFillTimes(slots, [], p, CHI, soon).map(iso)).toEqual([
      "2026-12-24T15:00:00.000Z",
      "2026-12-26T16:00:00.000Z",
    ]);
  });
  it("shows a slot in the spring gap once", () => {
    const n = new Date("2026-03-05T12:00:00Z");
    const p = { start: new Date("2026-03-08T00:00:00Z"), end: new Date("2026-03-09T00:00:00Z") };
    expect(freeAutoFillTimes([{ day: 0, time: "02:30" }], [], p, CHI, n).map(iso)).toEqual([
      "2026-03-08T08:30:00.000Z",
    ]);
  });
});

describe("parseAutoFillSettings", () => {
  const base = { enabled: true, platforms: ["instagram", "youtube"], includeChildren: false, timeZone: CHI };

  it("passes a valid body and drops duplicate platforms", () => {
    const r = parseAutoFillSettings({ ...base, platforms: ["instagram", "youtube", "instagram"] });
    expect(r).toEqual({
      ok: true,
      value: { enabled: true, platforms: ["instagram", "youtube"], includeChildren: false, timeZone: CHI },
    });
  });
  it("refuses TikTok", () => {
    expect(parseAutoFillSettings({ ...base, platforms: ["tiktok"] })).toEqual({
      ok: false,
      error: "TikTok can't be auto-filled: TikTok asks you to choose each post's settings yourself.",
    });
  });
  it("refuses an unknown platform", () => {
    expect(parseAutoFillSettings({ ...base, platforms: ["myspace"] })).toEqual({
      ok: false,
      error: "Unknown platform.",
    });
  });
  it("needs a platform when on", () => {
    expect(parseAutoFillSettings({ ...base, platforms: [] })).toEqual({
      ok: false,
      error: "Choose at least one platform for auto-fill.",
    });
    expect(parseAutoFillSettings({ ...base, enabled: false, platforms: [] }).ok).toBe(true);
  });
  it("refuses an unknown time zone", () => {
    expect(parseAutoFillSettings({ ...base, timeZone: "Mars/Base" })).toEqual({
      ok: false,
      error: "Your browser's time zone wasn't recognised. Reload the page and try again.",
    });
  });
  it("refuses non-boolean switches", () => {
    const error = "Send enabled and includeChildren as true or false.";
    expect(parseAutoFillSettings({ ...base, enabled: "yes" })).toEqual({ ok: false, error });
    expect(parseAutoFillSettings({ ...base, includeChildren: 1 })).toEqual({ ok: false, error });
    expect(parseAutoFillSettings(null)).toEqual({ ok: false, error });
  });
  it("takes a color, leaves out one the page did not send, and never the picture posts switch", () => {
    const value = { enabled: true, platforms: ["instagram", "youtube"], includeChildren: false, timeZone: CHI };
    for (const brandColor of ["#0a5c8a", null]) {
      expect(parseAutoFillSettings({ ...base, picturePosts: true, brandColor })).toEqual({ ok: true, value: { ...value, brandColor } });
    }
    const before = parseAutoFillSettings(base);
    expect(before.ok && Object.keys(before.value)).toEqual(Object.keys(value));
  });
  it("refuses a color that is none", () => {
    for (const brandColor of ["red", "#FFF", "#0A5C8A", "#0a5c8a;", 5]) {
      expect(parseAutoFillSettings({ ...base, brandColor })).toEqual({
        ok: false,
        error: "That color couldn't be read. Choose it again.",
      });
    }
  });
  it("reads the picture posts switch on its own", () => {
    expect(parsePictureSettings({ picturePosts: true, brandColor: "#0a5c8a" })).toEqual({
      ok: true,
      value: { picturePosts: true, brandColor: "#0a5c8a" },
    });
    expect(parsePictureSettings({ picturePosts: true, brandColor: null })).toEqual({ ok: true, value: { picturePosts: true, brandColor: null } });
    const off = parsePictureSettings({ picturePosts: false, platforms: ["x"] });
    expect(off.ok && Object.keys(off.value)).toEqual(["picturePosts"]);
    const color = parsePictureSettings({ brandColor: null, enabled: true });
    expect(color).toEqual({ ok: true, value: { brandColor: null } });
    expect(color.ok && Object.keys(color.value)).toEqual(["brandColor"]);
    for (const picturePosts of ["yes", 1, null, undefined]) {
      expect(parsePictureSettings({ picturePosts })).toEqual({ ok: false, error: "Send picturePosts as true or false." });
    }
    expect(parsePictureSettings({ picturePosts: true, brandColor: "red" })).toEqual({
      ok: false,
      error: "That color couldn't be read. Choose it again.",
    });
  });
  it("keeps defaults inside the offered list", () => {
    for (const p of AUTO_FILL_DEFAULT_PLATFORMS) expect(AUTO_FILL_OFFERED_PLATFORMS).toContain(p);
    expect(AUTO_FILL_OFFERED_PLATFORMS).not.toContain("tiktok");
  });
});
