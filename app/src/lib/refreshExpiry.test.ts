import { describe, expect, it } from "vitest";

import { keptRefreshEnd, refreshExpiresAtFrom } from "./refreshExpiry";

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe("refreshExpiresAtFrom", () => {
  it("now + the seconds the platform said", () => {
    expect(refreshExpiresAtFrom(180 * 24 * 3600, NOW)).toEqual(new Date(NOW + 180 * DAY));
  });

  it("nothing usable said: no date", () => {
    for (const value of [undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, "86400"]) {
      expect(refreshExpiresAtFrom(value, NOW)).toBeNull();
    }
  });

  // R96 review: a huge finite value made an Invalid Date, and Prisma refused the
  // whole refresh write (TikTok's rotated token with it).
  it("not a valid time, or more than 2 years ahead: no date", () => {
    expect(refreshExpiresAtFrom(Number.MAX_VALUE, NOW)).toBeNull();
    expect(refreshExpiresAtFrom(1e15, NOW)).toBeNull();
    expect(refreshExpiresAtFrom((2 * 365 * DAY) / 1000 + 3600 * 24, NOW)).toBeNull();
    expect(refreshExpiresAtFrom((365 * DAY) / 1000, NOW)).toEqual(new Date(NOW + 365 * DAY));
  });
});

// R96 review: now + time left drifts by seconds on every refresh; the warning is
// keyed by the exact date, so a drifting date warned the owners daily.
describe("keptRefreshEnd", () => {
  const stored = new Date(NOW + 6 * DAY);

  it("within an hour of the stored date: the stored date is kept", () => {
    expect(keptRefreshEnd(stored, new Date(stored.getTime() + 7_000))).toEqual(stored);
    expect(keptRefreshEnd(stored.toISOString(), new Date(stored.getTime() - HOUR))).toEqual(stored);
  });

  it("more than an hour apart, or nothing stored: the new date", () => {
    const later = new Date(stored.getTime() + 3 * DAY);
    expect(keptRefreshEnd(stored, later)).toEqual(later);
    expect(keptRefreshEnd(stored, new Date(stored.getTime() + HOUR + 1))).toEqual(new Date(stored.getTime() + HOUR + 1));
    expect(keptRefreshEnd(null, later)).toEqual(later);
    expect(keptRefreshEnd(undefined, later)).toEqual(later);
  });

  it("no new date: none", () => {
    expect(keptRefreshEnd(stored, null)).toBeNull();
  });
});
