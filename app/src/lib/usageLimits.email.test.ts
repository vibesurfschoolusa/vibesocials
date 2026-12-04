import { describe, expect, it } from "vitest";

import { DEFAULT_EMAIL_DAILY_LIMIT, emailDailyLimit, routineEmailCeiling } from "./usageLimits";

// R92-E: the whole service's emails in a UTC day (Resend's free plan sends 100
// a day for all email together), and the share routine emails may use.
describe("emailDailyLimit", () => {
  it("is 100 (Resend's free plan) when EMAIL_DAILY_LIMIT is unset or empty", () => {
    expect(DEFAULT_EMAIL_DAILY_LIMIT).toBe(100);
    expect(emailDailyLimit({})).toBe(100);
    expect(emailDailyLimit({ EMAIL_DAILY_LIMIT: "" })).toBe(100);
  });

  it("is EMAIL_DAILY_LIMIT when it is a whole number above zero", () => {
    expect(emailDailyLimit({ EMAIL_DAILY_LIMIT: "3000" })).toBe(3000);
    expect(emailDailyLimit({ EMAIL_DAILY_LIMIT: " 250 " })).toBe(250);
  });

  it("is 100 when EMAIL_DAILY_LIMIT is not a whole number above zero", () => {
    for (const value of ["abc", "-5", "12.5", "0", "1e3", "99999999999999999999"]) {
      expect(emailDailyLimit({ EMAIL_DAILY_LIMIT: value }), value).toBe(100);
    }
  });
});

describe("routineEmailCeiling", () => {
  it("is 60% of the day's limit, rounded down", () => {
    expect(routineEmailCeiling(100)).toBe(60);
    expect(routineEmailCeiling(3000)).toBe(1800);
    expect(routineEmailCeiling(7)).toBe(4);
  });
});
