import { describe, expect, it } from "vitest";

import { DAILY_POST_LIMIT_CODE, OWNER_DAILY_POST_LIMIT_CODE, SERVICE_DAILY_POST_LIMIT_CODE, X_MONTHLY_LIMIT_CODE } from "./usageLimits";
import { utcDaySpanSentence, withUtcDaySpan } from "./utcDaySpan";

// R82-T round 2: the daily limits count a UTC day; the page says what that day
// covers in the person's own time, from the instant it sent.
describe("utcDaySpanSentence", () => {
  it("Chicago, Monday 7 PM: the UTC Tuesday, Monday 6 PM to Tuesday 6 PM", () => {
    expect(utcDaySpanSentence(new Date("2026-12-08T01:00:00Z"), "America/Chicago")).toBe(
      "That UTC day, Tuesday, December 8, runs from Monday, 6:00 PM CST to Tuesday, 6:00 PM CST your time.",
    );
  });

  it("Honolulu, 3 PM: the next UTC day, 2 PM to 2 PM", () => {
    expect(utcDaySpanSentence(new Date("2026-12-08T01:00:00Z"), "Pacific/Honolulu")).toBe(
      "That UTC day, Tuesday, December 8, runs from Monday, 2:00 PM HST to Tuesday, 2:00 PM HST your time.",
    );
  });

  it("Auckland, Tuesday 11 AM: the PREVIOUS UTC day, 1 PM to 1 PM", () => {
    expect(utcDaySpanSentence(new Date("2026-12-07T22:00:00Z"), "Pacific/Auckland")).toBe(
      "That UTC day, Monday, December 7, runs from Monday, 1:00 PM GMT+13 to Tuesday, 1:00 PM GMT+13 your time.",
    );
  });

  it("a UTC browser: midnight to midnight", () => {
    expect(utcDaySpanSentence(new Date("2026-12-08T15:00:00Z"), "UTC")).toBe(
      "That UTC day, Tuesday, December 8, runs from Tuesday, 12:00 AM UTC to Wednesday, 12:00 AM UTC your time.",
    );
  });

  it("the day the clocks spring forward in Chicago: the true local times", () => {
    expect(utcDaySpanSentence(new Date("2027-03-14T12:00:00Z"), "America/Chicago")).toBe(
      "That UTC day, Sunday, March 14, runs from Saturday, 6:00 PM CST to Sunday, 7:00 PM CDT your time.",
    );
  });

  it("no usable zone or no valid instant: nothing", () => {
    expect(utcDaySpanSentence(new Date("2026-12-08T01:00:00Z"), "Not/AZone")).toBeNull();
    expect(utcDaySpanSentence(new Date(Number.NaN), "UTC")).toBeNull();
  });
});

describe("withUtcDaySpan", () => {
  const sent = "2026-12-08T01:00:00.000Z";
  const server = "That day (UTC) already has 15 posts, which is this workspace's daily limit. Pick another day.";

  it.each([DAILY_POST_LIMIT_CODE, OWNER_DAILY_POST_LIMIT_CODE, SERVICE_DAILY_POST_LIMIT_CODE])(
    "%s: the server's sentence, then the span",
    (code) => {
      expect(withUtcDaySpan(server, { error: server, code }, sent, "America/Chicago")).toBe(
        `${server} That UTC day, Tuesday, December 8, runs from Monday, 6:00 PM CST to Tuesday, 6:00 PM CST your time.`,
      );
    },
  );

  it("another code, no code, or no instant sent: the text as it is", () => {
    expect(withUtcDaySpan("X is full.", { code: X_MONTHLY_LIMIT_CODE }, sent, "America/Chicago")).toBe("X is full.");
    expect(withUtcDaySpan("Nope.", { error: "Nope." }, sent, "America/Chicago")).toBe("Nope.");
    expect(withUtcDaySpan(server, { code: DAILY_POST_LIMIT_CODE }, null, "America/Chicago")).toBe(server);
    expect(withUtcDaySpan(server, null, sent, "America/Chicago")).toBe(server);
  });
});
