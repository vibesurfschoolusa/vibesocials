import type { Platform } from "@prisma/client";
import { describe, expect, it } from "vitest";

import {
  EXPIRY_WARNING_LEAD_MS,
  FREE_INLINE_REFRESH_DAILY_CAP,
  GOOGLE_IDLE_REFRESH_MS,
  HEALTH_SWEEP_PAGE_SIZE,
  FAILED_INLINE_REFRESH_SHARE_MS,
  INLINE_REFRESH_BUDGET_MS,
  REFRESH_HORIZON_MS,
  connectionEndsAt,
  expiryNoticeDue,
  expiryNoticeWhere,
  hasUnrenewableExpiry,
  refreshEndNoticeWhere,
  sameEndWhere,
  inlineRefreshQueue,
  isProactiveRefreshEligible,
  proactiveRefreshWhere,
  refreshesInline,
} from "./connectionHealthSweep";

const NOW = new Date("2026-07-26T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function conn(
  overrides: Partial<{
    platform: Platform;
    needsReconnect: boolean;
    expiresAt: Date | null;
    refreshToken: string | null;
  }> = {},
) {
  return {
    platform: "tiktok" as Platform,
    needsReconnect: false,
    expiresAt: new Date("2026-04-01T00:00:00Z"),
    refreshToken: "refresh-token" as string | null,
    ...overrides,
  };
}

describe("constants", () => {
  it("pins the Google idle window (7 days) and the page size", () => {
    expect(GOOGLE_IDLE_REFRESH_MS).toBe(604_800_000);
    expect(HEALTH_SWEEP_PAGE_SIZE).toBe(1000);
  });
});

describe("isProactiveRefreshEligible", () => {
  it("refreshes a token already expired", () => {
    expect(isProactiveRefreshEligible(conn(), NOW)).toBe(true);
  });

  it("refreshes a token expiring within the 24h horizon", () => {
    const expiresAt = new Date(NOW.getTime() + REFRESH_HORIZON_MS - 60_000);
    expect(isProactiveRefreshEligible(conn({ expiresAt }), NOW)).toBe(true);
  });

  it("skips a token with plenty of life left", () => {
    const expiresAt = new Date(NOW.getTime() + REFRESH_HORIZON_MS + 60_000);
    expect(isProactiveRefreshEligible(conn({ expiresAt }), NOW)).toBe(false);
  });

  it("skips connections already flagged needsReconnect (owner already notified)", () => {
    expect(isProactiveRefreshEligible(conn({ needsReconnect: true }), NOW)).toBe(false);
  });

  it("skips connections with no expiry at all (e.g. X OAuth1 — nothing to refresh)", () => {
    expect(isProactiveRefreshEligible(conn({ platform: "x", expiresAt: null }), NOW)).toBe(false);
    expect(isProactiveRefreshEligible(conn({ expiresAt: null }), NOW)).toBe(false);
  });

  it("accepts ISO-string expiresAt (step.run serialization)", () => {
    expect(
      isProactiveRefreshEligible(
        {
          platform: "tiktok",
          needsReconnect: false,
          expiresAt: "2026-04-01T00:00:00.000Z" as unknown as Date,
          refreshToken: "refresh-token",
        },
        NOW,
      ),
    ).toBe(true);
  });

  describe("TikTok keeps the 24 h horizon", () => {
    it("expiring in 23 h -> eligible", () => {
      const expiresAt = new Date(NOW.getTime() + 23 * HOUR);
      expect(isProactiveRefreshEligible(conn({ platform: "tiktok", expiresAt }), NOW)).toBe(true);
    });

    it("expiring in 25 h -> not eligible", () => {
      const expiresAt = new Date(NOW.getTime() + 25 * HOUR);
      expect(isProactiveRefreshEligible(conn({ platform: "tiktok", expiresAt }), NOW)).toBe(false);
    });

    it.each(["linkedin", "pinterest"] as const)(
      "%s with a refresh token expiring in 23 h -> eligible (other platforms keep the 24 h horizon)",
      (platform) => {
        const expiresAt = new Date(NOW.getTime() + 23 * HOUR);
        expect(isProactiveRefreshEligible(conn({ platform, expiresAt }), NOW)).toBe(true);
      },
    );
  });

  // R5-publishing L1: a refresh that can do nothing cost two executions a day per
  // connection, forever. Facebook and Instagram hold Page tokens with no refresh
  // token, and LinkedIn issues none to this app; the pre-expiry warning covers them.
  describe("a connection with no refresh token is never refreshed", () => {
    it.each(["facebook_page", "instagram", "linkedin", "tiktok", "youtube"] as const)("%s", (platform) => {
      const expiresAt = new Date(NOW.getTime() - 30 * DAY);
      expect(isProactiveRefreshEligible(conn({ platform, expiresAt, refreshToken: null }), NOW)).toBe(false);
    });
  });

  // 2026-11-01 scale audit (jobs, token refresh): a Google access token lives 1 h,
  // so its expiresAt is about the last refresh + 1 h. Refreshing every expired
  // Google token daily is ~8,600 pointless calls; only one idle for ~7 days (far
  // inside the 6-month unused-refresh-token expiry, V19) needs the keep-alive.
  describe.each(["youtube", "google_business_profile"] as const)("%s: idle-only", (platform) => {
    it("expired 8 days ago -> eligible", () => {
      const expiresAt = new Date(NOW.getTime() - 8 * DAY);
      expect(isProactiveRefreshEligible(conn({ platform, expiresAt }), NOW)).toBe(true);
    });

    it("expired 6 days ago -> not eligible", () => {
      const expiresAt = new Date(NOW.getTime() - 6 * DAY);
      expect(isProactiveRefreshEligible(conn({ platform, expiresAt }), NOW)).toBe(false);
    });

    it("expired a minute ago, or expiring within 24 h -> not eligible (used recently)", () => {
      expect(
        isProactiveRefreshEligible(conn({ platform, expiresAt: new Date(NOW.getTime() - 60_000) }), NOW),
      ).toBe(false);
      expect(
        isProactiveRefreshEligible(conn({ platform, expiresAt: new Date(NOW.getTime() + HOUR) }), NOW),
      ).toBe(false);
    });

    it("is eligible exactly past the idle window, not at it", () => {
      expect(
        isProactiveRefreshEligible(
          conn({ platform, expiresAt: new Date(NOW.getTime() - GOOGLE_IDLE_REFRESH_MS) }),
          NOW,
        ),
      ).toBe(false);
      expect(
        isProactiveRefreshEligible(
          conn({ platform, expiresAt: new Date(NOW.getTime() - GOOGLE_IDLE_REFRESH_MS - 1) }),
          NOW,
        ),
      ).toBe(true);
    });

    it("a flagged or expiry-less Google connection is still skipped", () => {
      const expiresAt = new Date(NOW.getTime() - 30 * DAY);
      expect(isProactiveRefreshEligible(conn({ platform, expiresAt, needsReconnect: true }), NOW)).toBe(false);
      expect(isProactiveRefreshEligible(conn({ platform, expiresAt: null }), NOW)).toBe(false);
    });
  });
});

// The cron pages ids with this WHERE (one SQL filter instead of loading ~8,600
// full rows); it must select exactly what isProactiveRefreshEligible accepts.
describe("proactiveRefreshWhere", () => {
  const where = proactiveRefreshWhere(NOW);

  it("excludes flagged connections", () => {
    expect(where.needsReconnect).toBe(false);
  });

  it("excludes connections with no refresh token (nothing to refresh)", () => {
    expect(where.refreshToken).toEqual({ not: null });
  });

  it("is a two-branch OR: Google idle-only, every other platform on the 24 h horizon", () => {
    expect(where.OR).toEqual([
      {
        platform: { in: ["youtube", "google_business_profile"] },
        expiresAt: { not: null, lt: new Date(NOW.getTime() - GOOGLE_IDLE_REFRESH_MS) },
      },
      {
        platform: { notIn: ["youtube", "google_business_profile"] },
        expiresAt: { not: null, lt: new Date(NOW.getTime() + REFRESH_HORIZON_MS) },
      },
    ]);
  });

  it("never selects a null expiresAt (X OAuth 1.0a)", () => {
    for (const branch of where.OR as Array<{ expiresAt: { not: null } }>) {
      expect(branch.expiresAt.not).toBeNull();
    }
  });

  // Evaluate the WHERE in JS and compare it with the pure rule over a grid.
  it("selects the same connections as isProactiveRefreshEligible", () => {
    type Branch = {
      platform: { in?: Platform[]; notIn?: Platform[] };
      expiresAt: { not: null; lt: Date };
    };
    const matches = (c: ReturnType<typeof conn>) =>
      c.needsReconnect === false &&
      c.refreshToken !== null &&
      (where.OR as Branch[]).some((branch) => {
        if (c.expiresAt === null) return false;
        const platformOk = branch.platform.in
          ? branch.platform.in.includes(c.platform)
          : !branch.platform.notIn!.includes(c.platform);
        return platformOk && c.expiresAt.getTime() < branch.expiresAt.lt.getTime();
      });

    const platforms: Platform[] = [
      "tiktok",
      "youtube",
      "x",
      "linkedin",
      "instagram",
      "google_business_profile",
      "facebook_page",
      "pinterest",
    ];
    const offsets = [-30 * DAY, -8 * DAY, -6 * DAY, -HOUR, 0, 23 * HOUR, 25 * HOUR, 40 * DAY, null];
    for (const platform of platforms) {
      for (const offset of offsets) {
        for (const needsReconnect of [false, true]) {
          for (const refreshToken of ["refresh-token", null]) {
            const c = conn({
              platform,
              needsReconnect,
              refreshToken,
              expiresAt: offset === null ? null : new Date(NOW.getTime() + offset),
            });
            expect(matches(c), `${platform} ${offset} ${needsReconnect} ${refreshToken}`).toBe(
              isProactiveRefreshEligible(c, NOW),
            );
          }
        }
      }
    }
  });
});

// R10 (V3): a free workspace's connections are refreshed in the sweep's own
// step, not fanned out (two uncounted executions each). "Free" is the rule the
// service pools use (serviceCapApplies): not grandfathered, not the
// operator's, and not paid for (paysForPlan) with billing on.
describe("refreshesInline: which workspaces' connections the sweep refreshes itself", () => {
  const ON = { BILLING_ENABLED: "true" };
  const OFF = {};
  const OWNER = { user: { email: "owner@example.com", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") } };
  const OPERATOR = { user: { email: "operator@example.com", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") } };
  const FREE = { billingExempt: false, plan: null, planStatus: null, trialEndsAt: null, currentPeriodEnd: null, members: [OWNER] };
  // R10-security M1: paid means a paid invoice recorded (planPaidAt).
  const PAID = {
    ...FREE,
    plan: "growth",
    planStatus: "active",
    currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY),
    planPaidAt: new Date(NOW.getTime() - 10 * DAY),
  };
  const withOperator = (env: Record<string, string>) => ({ ...env, ADMIN_EMAILS: "operator@example.com" });

  it("a free workspace is refreshed inline, with billing on or off", () => {
    expect(refreshesInline(FREE, NOW, ON)).toBe(true);
    expect(refreshesInline(FREE, NOW, OFF)).toBe(true);
    // In trial (no plan yet), ended, or a card trial Stripe has not been paid for: still free.
    expect(refreshesInline({ ...FREE, trialEndsAt: new Date(NOW.getTime() + 5 * DAY) }, NOW, ON)).toBe(true);
    expect(refreshesInline({ ...FREE, trialEndsAt: new Date(NOW.getTime() - 5 * DAY) }, NOW, ON)).toBe(true);
    expect(
      refreshesInline(
        { ...PAID, planStatus: "trialing", trialEndsAt: new Date(NOW.getTime() + 5 * DAY), planPaidAt: null },
        NOW,
        ON,
      ),
    ).toBe(true);
    // R10-security M1: active at Stripe with no paid invoice yet (the trial just ended): still free.
    expect(refreshesInline({ ...PAID, planPaidAt: null }, NOW, ON)).toBe(true);
    // With billing off nobody pays, so a plan does not keep the fan-out.
    expect(refreshesInline(PAID, NOW, OFF)).toBe(true);
  });

  it("a paid, grandfathered or operator-owned workspace keeps the fan-out", () => {
    expect(refreshesInline(PAID, NOW, ON)).toBe(false);
    expect(refreshesInline({ ...FREE, billingExempt: true }, NOW, ON)).toBe(false);
    expect(refreshesInline({ ...FREE, billingExempt: true }, NOW, OFF)).toBe(false);
    expect(refreshesInline({ ...FREE, members: [OWNER, OPERATOR] }, NOW, withOperator(OFF))).toBe(false);
    expect(refreshesInline({ ...FREE, members: [OPERATOR] }, NOW, withOperator(ON))).toBe(false);
  });

  it("an operator address that is not verified does not count (the operator rule)", () => {
    const unverified = { user: { ...OPERATOR.user, emailVerifiedAt: null } };
    expect(refreshesInline({ ...FREE, members: [unverified] }, NOW, withOperator(OFF))).toBe(true);
  });
});

describe("inlineRefreshQueue: at most the daily cap, soonest-expiring first", () => {
  const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();

  it("pins the cap (100 a day) and the step's time budget (200 s, inside the 300 s function limit)", () => {
    expect(FREE_INLINE_REFRESH_DAILY_CAP).toBe(100);
    expect(INLINE_REFRESH_BUDGET_MS).toBe(200_000);
    // R11 review: the reserved failed ones' own share of it.
    expect(FAILED_INLINE_REFRESH_SHARE_MS).toBe(40_000);
  });

  it("orders by expiresAt (ties by id) and leaves the rest for tomorrow", () => {
    const queue = inlineRefreshQueue(
      [
        { id: "c", expiresAt: at(-HOUR) },
        { id: "a", expiresAt: at(-DAY) },
        { id: "b", expiresAt: at(-HOUR) },
        { id: "d", expiresAt: at(HOUR) },
      ],
      3,
    );
    expect(queue).toEqual({ ids: ["a", "b", "c"], failedFirst: 0, leftForTomorrow: 1 });
  });

  // R11 review: the reserved failed ones run first, in their own share of the
  // time (refreshConnectionsInline), so hanging ones cannot push healthy ones
  // to tomorrow and a slow day cannot leave a failed one out.
  it("puts the reserved failed connections first (failedFirst), then the healthy ones", () => {
    const queue = inlineRefreshQueue(
      [
        { id: "failed-old", expiresAt: at(-10 * DAY), failed: true },
        { id: "healthy-late", expiresAt: at(-HOUR) },
        { id: "failed-new", expiresAt: at(-DAY), failed: true },
        { id: "healthy-early", expiresAt: at(-2 * HOUR), failed: false },
      ],
    );
    expect(queue).toEqual({
      ids: ["failed-old", "failed-new", "healthy-early", "healthy-late"],
      failedFirst: 2,
      leftForTomorrow: 0,
    });
  });

  it("150 due: the 100 soonest today, 50 left", () => {
    const due = Array.from({ length: 150 }, (_, i) => ({ id: `conn-${String(i).padStart(3, "0")}`, expiresAt: at(-(150 - i) * HOUR) }));
    const queue = inlineRefreshQueue(due.slice().reverse());
    expect(queue.ids).toEqual(due.slice(0, 100).map((row) => row.id));
    expect(queue.leftForTomorrow).toBe(50);
  });

  it("nothing due: nothing to do", () => {
    expect(inlineRefreshQueue([])).toEqual({ ids: [], failedFirst: 0, leftForTomorrow: 0 });
  });

  // R11-publishing L2: with more healthy ones due than the cap, a failed one
  // sorted after all of them was never reached. 10 of the places are kept for
  // failed ones.
  it("150 healthy due every day + 1 failed: the failed one is refreshed today, not never", () => {
    const healthy = Array.from({ length: 150 }, (_, i) => ({ id: `h-${String(i).padStart(3, "0")}`, expiresAt: at(-(150 - i) * HOUR) }));
    const failed = { id: "yt-failed", expiresAt: at(-30 * DAY), failed: true };
    const queue = inlineRefreshQueue([...healthy, failed]);
    expect(queue.ids).toHaveLength(100);
    expect(queue.ids[0]).toBe("yt-failed");
    expect(queue.failedFirst).toBe(1);
    expect(queue.ids.slice(1)).toEqual(healthy.slice(0, 99).map((row) => row.id));
    expect(queue.leftForTomorrow).toBe(51);
  });

  // Coordinator, round 11: within their places the failed ones go oldest
  // failure first, and a new failure moves a row to the back, so more than 10
  // failing ones take turns.
  it("15 failing over two days: the 10 oldest failures on day one, the other 5 first on day two", () => {
    const healthy = Array.from({ length: 150 }, (_, i) => ({ id: `h-${String(i).padStart(3, "0")}`, expiresAt: at(-HOUR) }));
    // f-14 failed longest ago, f-00 most recently; expiry would put f-00 first.
    const failing = Array.from({ length: 15 }, (_, i) => ({
      id: `f-${String(i).padStart(2, "0")}`,
      expiresAt: at(-(30 - i) * DAY),
      failed: true,
      failedAt: at(-(i + 1) * HOUR),
    }));
    const dayOne = inlineRefreshQueue([...healthy, ...failing]).ids.filter((id) => id.startsWith("f-"));
    expect(dayOne).toEqual(["f-14", "f-13", "f-12", "f-11", "f-10", "f-09", "f-08", "f-07", "f-06", "f-05"]);

    // They all fail again on day one: a new failure time, at the back.
    const dayTwoFailing = failing.map((row) => (dayOne.includes(row.id) ? { ...row, failedAt: at(DAY) } : row));
    const dayTwo = inlineRefreshQueue([...healthy, ...dayTwoFailing]).ids.filter((id) => id.startsWith("f-"));
    expect(dayTwo.slice(0, 5)).toEqual(["f-04", "f-03", "f-02", "f-01", "f-00"]);
    expect(dayTwo).toHaveLength(10);
  });

  it("a failed one without a failure time (a page memoized before this release) goes by expiry, after those with one", () => {
    const queue = inlineRefreshQueue([
      { id: "old-page", expiresAt: at(-30 * DAY), failed: true },
      { id: "timed", expiresAt: at(-DAY), failed: true, failedAt: at(-HOUR) },
    ]);
    expect(queue.ids).toEqual(["timed", "old-page"]);
  });

  it("at most 10 places go to failed ones while healthy ones wait; unused places go to the other kind", () => {
    const healthy = Array.from({ length: 150 }, (_, i) => ({ id: `h-${String(i).padStart(3, "0")}`, expiresAt: at(-HOUR) }));
    const failed = Array.from({ length: 30 }, (_, i) => ({ id: `f-${String(i).padStart(2, "0")}`, expiresAt: at(-DAY), failed: true }));
    const crowded = inlineRefreshQueue([...failed, ...healthy]);
    expect(crowded.ids.filter((id) => id.startsWith("f-"))).toEqual(failed.slice(0, 10).map((row) => row.id));
    expect(crowded.ids.filter((id) => id.startsWith("h-"))).toHaveLength(90);
    expect(crowded.failedFirst).toBe(10);

    // Few healthy ones: the failed ones fill the rest of the cap; the reserved
    // 10 first, the others after the healthy ones.
    const fewHealthy = inlineRefreshQueue([...failed, ...healthy.slice(0, 5)]);
    expect(fewHealthy.ids).toHaveLength(35);
    expect(fewHealthy.failedFirst).toBe(10);
    expect(fewHealthy.ids.slice(0, 10)).toEqual(failed.slice(0, 10).map((row) => row.id));
    expect(fewHealthy.ids.slice(10, 15)).toEqual(healthy.slice(0, 5).map((row) => row.id));
    expect(fewHealthy.ids.slice(15)).toEqual(failed.slice(10).map((row) => row.id));
  });
});

// R5-publishing M1: a token that cannot be renewed (LinkedIn gives this app no
// refresh token) used to die on its expiry date without a word to anyone.
describe("hasUnrenewableExpiry", () => {
  it("is true for a LinkedIn (or any other) connection with an expiry and no refresh token", () => {
    expect(hasUnrenewableExpiry(conn({ platform: "linkedin", refreshToken: null }))).toBe(true);
    expect(hasUnrenewableExpiry(conn({ platform: "tiktok", refreshToken: null }))).toBe(true);
  });

  it("is false when a refresh token can renew it", () => {
    expect(hasUnrenewableExpiry(conn({ platform: "linkedin" }))).toBe(false);
  });

  it("is false with no expiry (X OAuth 1.0a)", () => {
    expect(hasUnrenewableExpiry(conn({ platform: "x", expiresAt: null, refreshToken: null }))).toBe(false);
  });

  // Their stored expiresAt is the user token's 60 days, not the Page token's,
  // which does not expire on a clock: only a Graph 190 / 401 says it is dead.
  it.each(["facebook_page", "instagram"] as const)("is false for %s (a Page token)", (platform) => {
    expect(hasUnrenewableExpiry(conn({ platform, refreshToken: null }))).toBe(false);
  });
});

describe("expiryNoticeDue", () => {
  const linkedin = (
    expiresIn: number,
    more: Partial<{ expiryWarnedFor: Date | null; needsReconnect: boolean }> = {},
  ) => ({
    ...conn({ platform: "linkedin", refreshToken: null, expiresAt: new Date(NOW.getTime() + expiresIn) }),
    expiryWarnedFor: null as Date | null,
    ...more,
  });

  it("pins the lead time at 7 days", () => {
    expect(EXPIRY_WARNING_LEAD_MS).toBe(7 * DAY);
  });

  it("nothing while more than 7 days are left", () => {
    expect(expiryNoticeDue(linkedin(7 * DAY + HOUR), NOW)).toBeNull();
  });

  it("a warning once 7 days or fewer are left", () => {
    expect(expiryNoticeDue(linkedin(7 * DAY), NOW)).toBe("warning");
    expect(expiryNoticeDue(linkedin(HOUR), NOW)).toBe("warning");
  });

  it("no second warning for the same expiry", () => {
    const row = linkedin(3 * DAY);
    expect(expiryNoticeDue({ ...row, expiryWarnedFor: row.expiresAt }, NOW)).toBeNull();
  });

  it("a warning sent for an earlier expiry does not count (reconnected since)", () => {
    const row = linkedin(3 * DAY, { expiryWarnedFor: new Date(NOW.getTime() - 50 * DAY) });
    expect(expiryNoticeDue(row, NOW)).toBe("warning");
  });

  it("'lapsed' once the expiry has passed, warned or not", () => {
    const row = linkedin(-HOUR);
    expect(expiryNoticeDue(row, NOW)).toBe("lapsed");
    expect(expiryNoticeDue({ ...row, expiryWarnedFor: row.expiresAt }, NOW)).toBe("lapsed");
    expect(expiryNoticeDue(linkedin(0), NOW)).toBe("lapsed");
  });

  it("nothing for a flagged connection (the reconnect email covers it)", () => {
    expect(expiryNoticeDue(linkedin(-HOUR, { needsReconnect: true }), NOW)).toBeNull();
    expect(expiryNoticeDue(linkedin(DAY, { needsReconnect: true }), NOW)).toBeNull();
  });

  it("nothing for a renewable or Page-token connection", () => {
    expect(expiryNoticeDue({ ...linkedin(DAY), refreshToken: "refresh-token" }, NOW)).toBeNull();
    expect(expiryNoticeDue({ ...linkedin(-DAY), platform: "instagram" as Platform }, NOW)).toBeNull();
    expect(expiryNoticeDue({ ...linkedin(-DAY), platform: "facebook_page" as Platform }, NOW)).toBeNull();
  });

  it("accepts ISO strings (step output)", () => {
    const row = linkedin(DAY);
    const iso = row.expiresAt!.toISOString() as unknown as Date;
    expect(expiryNoticeDue({ ...row, expiresAt: iso, expiryWarnedFor: iso }, NOW)).toBeNull();
  });
});

describe("expiryNoticeWhere", () => {
  it("selects unflagged connections with no refresh token that expire within 7 days (or have), Page tokens left out", () => {
    expect(expiryNoticeWhere(NOW)).toEqual({
      needsReconnect: false,
      refreshToken: null,
      platform: { notIn: ["facebook_page", "instagram"] },
      expiresAt: { not: null, lte: new Date(NOW.getTime() + 7 * DAY) },
    });
  });
});

// R96 (LinkedIn's refresh token lasts a fixed 365 days, TikTok's 180): a sign-in
// whose refresh token ends on a date the platform told us is warned a week ahead.
describe("connectionEndsAt", () => {
  it("no refresh token: the access expiry (not for a Page token, nor with no expiry)", () => {
    const expiresAt = new Date(NOW.getTime() + DAY);
    expect(connectionEndsAt(conn({ platform: "linkedin", refreshToken: null, expiresAt }))).toEqual(expiresAt);
    expect(connectionEndsAt(conn({ platform: "facebook_page", refreshToken: null, expiresAt }))).toBeNull();
    expect(connectionEndsAt(conn({ platform: "x", refreshToken: null, expiresAt: null }))).toBeNull();
  });

  it("a refresh token whose end the platform said: that end, not the access expiry", () => {
    const refreshExpiresAt = new Date(NOW.getTime() + 6 * DAY);
    expect(connectionEndsAt({ ...conn({ expiresAt: new Date(NOW.getTime() - DAY) }), refreshExpiresAt })).toEqual(refreshExpiresAt);
    expect(connectionEndsAt({ ...conn(), refreshExpiresAt: refreshExpiresAt.toISOString() })).toEqual(refreshExpiresAt);
  });

  it("a refresh token with no end said: none", () => {
    expect(connectionEndsAt({ ...conn(), refreshExpiresAt: null })).toBeNull();
    expect(connectionEndsAt(conn())).toBeNull();
  });
});

describe("expiryNoticeDue: a refresh token that ends", () => {
  const tiktok = (endsIn: number, expiryWarnedFor: Date | null = null) => ({
    ...conn({ platform: "tiktok", expiresAt: new Date(NOW.getTime() + HOUR) }),
    refreshExpiresAt: new Date(NOW.getTime() + endsIn),
    expiryWarnedFor,
  });

  it("6 days away: a warning; 8 days away: nothing", () => {
    expect(expiryNoticeDue(tiktok(6 * DAY), NOW)).toBe("warning");
    expect(expiryNoticeDue(tiktok(8 * DAY), NOW)).toBeNull();
  });

  it("warned once for that end; a reconnect's new end inside the week is warned again", () => {
    const row = tiktok(6 * DAY);
    expect(expiryNoticeDue({ ...row, expiryWarnedFor: row.refreshExpiresAt }, NOW)).toBeNull();
    expect(expiryNoticeDue(tiktok(2 * DAY, row.refreshExpiresAt), NOW)).toBe("warning");
  });

  it("a reconnect that brings a later end (or none) clears it", () => {
    expect(expiryNoticeDue({ ...tiktok(6 * DAY), refreshExpiresAt: new Date(NOW.getTime() + 180 * DAY) }, NOW)).toBeNull();
    expect(expiryNoticeDue({ ...tiktok(6 * DAY), refreshExpiresAt: null }, NOW)).toBeNull();
  });

  it("'lapsed' once it has passed; nothing once flagged", () => {
    expect(expiryNoticeDue(tiktok(-HOUR), NOW)).toBe("lapsed");
    expect(expiryNoticeDue({ ...tiktok(-HOUR), needsReconnect: true }, NOW)).toBeNull();
  });
});

describe("refreshEndNoticeWhere", () => {
  it("selects unflagged connections with a refresh token whose end is within 7 days (or past)", () => {
    expect(refreshEndNoticeWhere(NOW)).toEqual({
      needsReconnect: false,
      refreshToken: { not: null },
      refreshExpiresAt: { not: null, lte: new Date(NOW.getTime() + 7 * DAY) },
    });
  });
});

describe("sameEndWhere", () => {
  it("guards a write on the column the end was read from", () => {
    const end = new Date(NOW.getTime() + DAY);
    expect(sameEndWhere(false, end)).toEqual({ refreshToken: null, expiresAt: end });
    expect(sameEndWhere(true, end)).toEqual({ refreshToken: { not: null }, refreshExpiresAt: end });
  });
});
