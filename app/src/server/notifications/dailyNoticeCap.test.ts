import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { consumeMock } = vi.hoisted(() => ({ consumeMock: vi.fn() }));
vi.mock("@/lib/rateLimit", () => ({ consumeFixedWindow: consumeMock }));
vi.mock("@/lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { DAILY_NOTICE_CAPS, dailyNoticeAllowed } from "./dailyNoticeCap";

// Red team 2026-12-24: one free account could repeat an action that emails
// someone until the whole service's email for the day was used.
describe("dailyNoticeAllowed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    consumeMock.mockReset();
    consumeMock.mockResolvedValue({ allowed: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts each kind per address and UTC day, at its cap, without the address in the key", async () => {
    for (const kind of ["password-changed", "account-deleted", "member-joined"] as const) {
      await expect(dailyNoticeAllowed(kind, "Owner@Example.com")).resolves.toBe(true);
      const call = consumeMock.mock.lastCall![0];
      expect(call.limit).toBe(DAILY_NOTICE_CAPS[kind]);
      expect(call.key).toMatch(new RegExp(`^notice-day:${kind}:.+:2026-12-24$`));
      expect(call.key.toLowerCase()).not.toContain("example.com");
      expect(call.resetAt).toEqual(new Date("2026-12-25T00:00:00Z"));
    }
    expect(DAILY_NOTICE_CAPS).toEqual({ "password-changed": 3, "account-deleted": 3, "member-joined": 10 });
  });

  it("refuses past the cap", async () => {
    consumeMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
    await expect(dailyNoticeAllowed("member-joined", "owner@example.com")).resolves.toBe(false);
  });
});
