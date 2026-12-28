import { describe, expect, it } from "vitest";

import { BILLING_TERMS_LAST_UPDATED } from "./billingTerms";
import {
  PRIVACY_LAST_UPDATED,
  TERMS_LAST_UPDATED,
  billingOnLastUpdated,
  legalDateValue,
  privacyLastUpdated,
  termsLastUpdated,
} from "./legalLastUpdated";
import { LEGAL_LAST_UPDATED } from "./siteInfo";

/** The Terms' and Privacy's "Last updated" with billing on: the later of the two texts' dates. */

describe("legalDateValue", () => {
  it("reads a date written the way the legal pages write it", () => {
    expect(legalDateValue("November 12, 2026")).toBe(Date.UTC(2026, 10, 12));
    expect(legalDateValue("January 1, 2027")).toBe(Date.UTC(2027, 0, 1));
    expect(legalDateValue("December 31, 2026")).toBe(Date.UTC(2026, 11, 31));
  });

  it("is NaN for anything else", () => {
    for (const label of ["", "2026-11-12", "Nov 12, 2026", "November 12 2026", "Smarch 12, 2026", "November 32, 2026"]) {
      expect(legalDateValue(label)).toBeNaN();
    }
  });

  it("reads both dates the pages use today", () => {
    expect(legalDateValue(LEGAL_LAST_UPDATED)).not.toBeNaN();
    expect(legalDateValue(BILLING_TERMS_LAST_UPDATED)).not.toBeNaN();
  });
});

describe("billingOnLastUpdated", () => {
  it("is the billing text's date when the operator approved it after the rest changed", () => {
    expect(billingOnLastUpdated("December 2, 2026", "November 12, 2026")).toBe("December 2, 2026");
  });

  it("is the rest of the page's date when that changed after the billing text", () => {
    expect(billingOnLastUpdated("November 10, 2026", "November 12, 2026")).toBe("November 12, 2026");
  });

  it("is that date when both are the same day", () => {
    expect(billingOnLastUpdated("November 12, 2026", "November 12, 2026")).toBe("November 12, 2026");
  });

  it("keeps the billing text's date when either cannot be read, so the page still renders", () => {
    expect(billingOnLastUpdated("November 10, 2026", "12/11/2026")).toBe("November 10, 2026");
    expect(billingOnLastUpdated("soon", "November 12, 2026")).toBe("soon");
  });

  it("uses the two dates in the code by default", () => {
    const expected =
      legalDateValue(BILLING_TERMS_LAST_UPDATED) >= legalDateValue(LEGAL_LAST_UPDATED)
        ? BILLING_TERMS_LAST_UPDATED
        : LEGAL_LAST_UPDATED;
    expect(billingOnLastUpdated()).toBe(expected);
  });
});

// F7 (R1 H1): the privacy policy changed on its own, so it carries its own date;
// the Terms keep theirs.
describe("privacyLastUpdated", () => {
  it("is a date written the way the legal pages write it, no earlier than the shared one", () => {
    expect(legalDateValue(PRIVACY_LAST_UPDATED)).not.toBeNaN();
    expect(legalDateValue(PRIVACY_LAST_UPDATED)).toBeGreaterThanOrEqual(legalDateValue(LEGAL_LAST_UPDATED));
  });

  // R9-pages L3: the usage-count retention line changed the policy on 15 November;
  // R36 pages note: the LinkedIn name line on 16 November;
  // R46 pages-a L3: the TikTok permissions line on 20 November;
  // Pinterest's Standard access: its paragraph lost the test area on 16 December;
  // R19: weekly auto-fill's AI processing and video stills, released on 18 December;
  // what the AI is told about the business, and listing numbers no longer stored, on 28 December.
  it("is the date of the policy's last change", () => {
    expect(PRIVACY_LAST_UPDATED).toBe("December 28, 2026");
  });

  it("billing off: the later of the privacy text's date and the shared date", () => {
    expect(privacyLastUpdated(false, "November 14, 2026", "November 12, 2026")).toBe("November 14, 2026");
    expect(privacyLastUpdated(false, "November 14, 2026", "December 1, 2026")).toBe("December 1, 2026");
  });

  it("billing on: the billing text counts too", () => {
    expect(privacyLastUpdated(true, "November 14, 2026", "November 12, 2026", "December 2, 2026")).toBe(
      "December 2, 2026",
    );
    expect(privacyLastUpdated(true, "November 14, 2026", "November 12, 2026", "November 10, 2026")).toBe(
      "November 14, 2026",
    );
  });

  it("billing off ignores the billing text's date", () => {
    expect(privacyLastUpdated(false, "November 14, 2026", "November 12, 2026", "December 2, 2026")).toBe(
      "November 14, 2026",
    );
  });

  it("an unreadable date is skipped, so the page still renders a date", () => {
    expect(privacyLastUpdated(false, "Nov 14", "November 12, 2026")).toBe("November 12, 2026");
  });

  it("defaults to today's texts", () => {
    expect(privacyLastUpdated(false)).toBe(PRIVACY_LAST_UPDATED);
  });
});

// R73-T item 5: the Terms changed on their own (Pinterest named), so they carry their own date too.
describe("termsLastUpdated", () => {
  it("is the date of the Terms' last change", () => {
    expect(TERMS_LAST_UPDATED).toBe("December 18, 2026");
  });

  it("billing off: the later of the Terms' date and the shared date", () => {
    expect(termsLastUpdated(false)).toBe(TERMS_LAST_UPDATED);
    expect(termsLastUpdated(false, "November 14, 2026", "December 1, 2026")).toBe("December 1, 2026");
  });

  it("billing on: the billing text counts too", () => {
    expect(termsLastUpdated(true, "November 14, 2026", "November 12, 2026", "December 2, 2026")).toBe("December 2, 2026");
    expect(termsLastUpdated(true)).toBe(TERMS_LAST_UPDATED);
  });
});
