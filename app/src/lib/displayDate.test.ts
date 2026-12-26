import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { accountDeleteLockedSentence, addressHeldSentence, emailChangeLockedSentence, formatDisplayDate, undoLockedAnswer, undoLockedSentence } from "./displayDate";

// R6-pages L8: one date format across Settings (account, team, connect link).
describe("formatDisplayDate", () => {
  it("writes the month in full, then the day and the year", () => {
    expect(formatDisplayDate("2026-11-21T12:00:00.000Z")).toBe("November 21, 2026");
    expect(formatDisplayDate(new Date("2026-03-02T12:00:00.000Z"))).toBe("March 2, 2026");
  });

  it("writes nothing for a value that isn't a date", () => {
    expect(formatDisplayDate("not a date")).toBe("");
  });
});

// R6-security M1: a new email change waits until the undo window has closed.
describe("emailChangeLockedSentence", () => {
  it("says why and from when", () => {
    expect(emailChangeLockedSentence("2026-11-21T12:00:00.000Z")).toBe(
      "You changed your email recently; you can change it again after November 21, 2026.",
    );
  });
});

describe("one date format across Settings", () => {
  const source = (file: string) => readFileSync(join(__dirname, "..", "components", file), "utf8");

  it("account-section and connect-link-section write dates only with it", () => {
    for (const file of ["account-section.tsx", "connect-link-section.tsx"]) {
      expect(source(file)).toContain("formatDisplayDate(");
      expect(source(file)).not.toContain("toLocaleDateString");
    }
  });

  it("team-section's invite date line uses it", () => {
    const team = source("team-section.tsx");
    expect(team).toMatch(/function formatDate\(iso: string\): string \{[^}]*return formatDisplayDate\(date\);/);
    expect(team).not.toContain("toLocaleDateString");
  });
});

// R6-security M1: the confirm page's refusal when another account's undo may
// still take the address back.
describe("addressHeldSentence", () => {
  it("says why the email is unchanged and from when to ask again", () => {
    expect(addressHeldSentence("2026-11-17T12:00:00.000Z")).toBe(
      "This address was another Vibe Socials account's sign-in email until recently, and that account can take it back until November 17, 2026, so your email is unchanged. After that, ask for the change again in Settings, Account.",
    );
  });
});

describe("accountDeleteLockedSentence", () => {
  it("says when the account can be deleted, and the other way out", () => {
    expect(accountDeleteLockedSentence("2026-11-17T12:00:00.000Z")).toBe(
      "You changed your email recently. You can delete the account after November 17, 2026, or undo the change from the link sent to your previous address.",
    );
  });
});

// Review 2026-12-25: the server's date could be a day off for the person reading it.
describe("undoLockedAnswer", () => {
  const until = "2026-12-28T20:00:00.000Z";

  it("writes the refusal again from its kind and time", () => {
    for (const kind of ["delete_own", "delete_other", "step_down", "leave"] as const) {
      expect(undoLockedAnswer({ error: "the server's words", undoLock: kind, until })).toBe(undoLockedSentence(kind, until));
    }
  });

  it("uses the reader's own date", () => {
    const zone = process.env.TZ;
    try {
      process.env.TZ = "Australia/Sydney";
      expect(undoLockedAnswer({ undoLock: "leave", until })).toContain("after December 29, 2026");
      process.env.TZ = "UTC";
      expect(undoLockedAnswer({ undoLock: "leave", until })).toContain("after December 28, 2026");
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("null for any other answer", () => {
    for (const data of [null, undefined, {}, { error: "x" }, { until }, { undoLock: "toString", until }, { undoLock: "leave", until: "soon" }]) {
      expect(undoLockedAnswer(data)).toBeNull();
    }
  });
});
