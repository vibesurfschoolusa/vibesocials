import { describe, expect, it } from "vitest";

import { sameTextKey } from "./sameReplyText";

// R79: a reply the person sent may come back from Google spaced or encoded
// differently; it is still their own reply, not "someone else's".
describe("sameTextKey", () => {
  it("treats line endings, runs of spaces and outer space as the same text", () => {
    expect(sameTextKey("Thanks,  Joni!\r\nSee you soon. ")).toBe(sameTextKey("Thanks, Joni!\nSee you soon."));
    expect(sameTextKey("  Thanks!\n")).toBe("Thanks!");
  });

  it("treats the two Unicode forms of an accented letter as the same text", () => {
    expect(sameTextKey("Caf\u00e9")).toBe(sameTextKey("Cafe\u0301"));
  });

  it("keeps different words different, including case and punctuation", () => {
    expect(sameTextKey("Thanks!")).not.toBe(sameTextKey("Thanks"));
    expect(sameTextKey("thanks!")).not.toBe(sameTextKey("Thanks!"));
    expect(sameTextKey("Thnaks!")).not.toBe(sameTextKey("Thanks!"));
  });

  it("an empty or blank text is empty", () => {
    expect(sameTextKey(" \n ")).toBe("");
  });
});
