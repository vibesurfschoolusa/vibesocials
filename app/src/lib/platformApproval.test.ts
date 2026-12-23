import { describe, expect, it } from "vitest";

import type { Platform } from "@prisma/client";
import { PLATFORM_LABELS } from "@/lib/platforms";

import { appReviewOpen, pinterestReviewOpen, STILL_REVIEWING } from "./platformApproval";

const ALL = Object.keys(PLATFORM_LABELS) as Platform[];

// R88-A: the one place that says which platforms are still reviewing the app.
describe("appReviewOpen", () => {
  // R90-F: the approval-day pin, the one test that names today's list on purpose.
  // When a platform approves the app, docs/OPERATING.md says to change this line
  // together with STILL_REVIEWING; every other test follows the list.
  // TikTok approved Direct Post in December 2026.
  it("LinkedIn is reviewing today, as STILL_REVIEWING lists", () => {
    expect(STILL_REVIEWING).toEqual(["linkedin"]);
  });

  it("every platform but Pinterest is reviewing exactly when STILL_REVIEWING lists it", () => {
    for (const platform of ALL.filter((p) => p !== "pinterest")) {
      expect(appReviewOpen(platform), platform).toBe(STILL_REVIEWING.includes(platform));
    }
  });

  it("every platform Meta, Google and X approved has no review open", () => {
    for (const platform of ["facebook_page", "instagram", "youtube", "google_business_profile", "x"] as const) {
      expect(appReviewOpen(platform, { pinterestTestMode: true }), platform).toBe(false);
    }
  });

  it("Pinterest is reviewing exactly while it runs in test mode", () => {
    expect(appReviewOpen("pinterest", { pinterestTestMode: true })).toBe(true);
    expect(appReviewOpen("pinterest", { pinterestTestMode: false })).toBe(false);
  });

  it("Pinterest counts as reviewing when the mode is not known, so nothing promises it", () => {
    expect(appReviewOpen("pinterest")).toBe(true);
  });

  it("the mode changes nothing for the other platforms", () => {
    for (const platform of ALL.filter((p) => p !== "pinterest")) {
      expect(appReviewOpen(platform, { pinterestTestMode: true }), platform).toBe(appReviewOpen(platform, { pinterestTestMode: false }));
    }
  });
});

describe("pinterestReviewOpen", () => {
  it("follows PINTEREST_API_ENV: sandbox (any case) is reviewing, anything else or unset is not", () => {
    expect(pinterestReviewOpen({ PINTEREST_API_ENV: "sandbox" })).toBe(true);
    expect(pinterestReviewOpen({ PINTEREST_API_ENV: " Sandbox " })).toBe(true);
    expect(pinterestReviewOpen({ PINTEREST_API_ENV: "live" })).toBe(false);
    expect(pinterestReviewOpen({})).toBe(false);
  });
});
