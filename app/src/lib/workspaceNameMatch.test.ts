import { describe, expect, it } from "vitest";

import { workspaceNameMatches } from "./workspaceNameMatch";

// R111 "names" L: an iPhone's Smart Punctuation types a curly apostrophe, and a
// keyboard suggestion leaves a trailing space; neither may stop a delete.
describe("workspaceNameMatches", () => {
  it("a curly apostrophe typed for a straight one, and the reverse", () => {
    expect(workspaceNameMatches("Joe\u2019s Surf Shop", "Joe's Surf Shop")).toBe(true);
    expect(workspaceNameMatches("Joe's Surf Shop", "Joe\u2019s Surf Shop")).toBe(true);
    expect(workspaceNameMatches("Joe\u2018s Surf Shop", "Joe's Surf Shop")).toBe(true);
  });

  it("a trailing or leading space", () => {
    expect(workspaceNameMatches("Joe's Surf Shop ", "Joe's Surf Shop")).toBe(true);
    expect(workspaceNameMatches("  Joe's Surf Shop", "Joe's Surf Shop")).toBe(true);
  });

  it("a double space on either side", () => {
    expect(workspaceNameMatches("Surf  Co", "Surf Co")).toBe(true);
    expect(workspaceNameMatches("Surf Co", "Surf  Co")).toBe(true);
  });

  it("the same letters composed (NFC) or decomposed (NFD)", () => {
    const nfc = "Caf\u00e9 Surf";
    const nfd = "Cafe\u0301 Surf";
    expect(workspaceNameMatches(nfd, nfc)).toBe(true);
    expect(workspaceNameMatches(nfc, nfd)).toBe(true);
  });

  it("a wrong name is still refused, and letter case still counts", () => {
    for (const typed of ["Joe Surf Shop", "joe's surf shop", "Joe's Surf", "", "Joes Surf Shop"]) {
      expect(workspaceNameMatches(typed, "Joe's Surf Shop")).toBe(false);
    }
  });
});
