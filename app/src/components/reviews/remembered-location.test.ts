import { describe, expect, it } from "vitest";

import {
  forgetAskLocation,
  readOnlyAskLocation,
  readRememberedAskLocation,
  readRememberedLocation,
  rememberAskLocation,
  rememberLocation,
  rememberWholeAskList,
} from "./remembered-location";

/** A Storage stand-in: a Map, or one whose every call throws (a private window, blocked site data). */
function memoryStorage(): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  const map = new Map<string, string>();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value), removeItem: (key) => void map.delete(key) };
}
const throwingStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = {
  removeItem: () => {
    throw new Error("SecurityError");
  },
  getItem: () => {
    throw new Error("SecurityError");
  },
  setItem: () => {
    throw new Error("QuotaExceededError");
  },
};

// WA (30 Nov): the Reviews page remembers an owner's last location, per workspace.
describe("remembered Reviews location", () => {
  it("reads back the last pick for the same workspace only", () => {
    const storage = memoryStorage();
    rememberLocation("ws-1", "accounts/1/locations/2", storage);
    expect(readRememberedLocation("ws-1", storage)).toBe("accounts/1/locations/2");
    expect(readRememberedLocation("ws-2", storage)).toBeNull();
  });

  it("nothing remembered reads null", () => {
    expect(readRememberedLocation("ws-1", memoryStorage())).toBeNull();
  });

  // Looking at another location's reviews must not change whom the next customer reviews.
  it("Ask for a review remembers its own, apart from the Reviews page's", () => {
    const storage = memoryStorage();
    rememberLocation("ws-1", "accounts/1/locations/2", storage);
    expect(readRememberedAskLocation("ws-1", storage)).toBeNull();
    rememberAskLocation("ws-1", "accounts/1/locations/3", storage);
    expect(readRememberedAskLocation("ws-1", storage)).toBe("accounts/1/locations/3");
    expect(readRememberedAskLocation("ws-2", storage)).toBeNull();
    expect(readRememberedLocation("ws-1", storage)).toBe("accounts/1/locations/2");
    expect(readRememberedAskLocation("ws-1", throwingStorage)).toBeNull();
    expect(() => rememberAskLocation("ws-1", "x", throwingStorage)).not.toThrow();
  });

  it("the only location is kept apart from a pick, and goes when there are more", () => {
    const storage = memoryStorage();
    rememberWholeAskList("ws-1", ["A"], storage);
    expect(readOnlyAskLocation("ws-1", storage)).toBe("A");
    expect(readRememberedAskLocation("ws-1", storage)).toBeNull();
    rememberWholeAskList("ws-1", ["A", "B"], storage);
    expect(readOnlyAskLocation("ws-1", storage)).toBeNull();
    expect(() => rememberWholeAskList("ws-1", ["A"], throwingStorage)).not.toThrow();
  });

  it.each([
    ["stays while it is offered among several", ["A", "B"], "B"],
    ["goes when it is no longer offered", ["A", "C"], null],
    ["goes when only one location is left", ["B"], null],
  ])("a pick %s", (_label, offered, left) => {
    const storage = memoryStorage();
    rememberAskLocation("ws-1", "B", storage);
    rememberWholeAskList("ws-1", offered, storage);
    expect(readRememberedAskLocation("ws-1", storage)).toBe(left);
  });

  it("a pick that is gone is forgotten; one made in another tab since stays", () => {
    const storage = memoryStorage();
    rememberAskLocation("ws-1", "B", storage);
    forgetAskLocation("ws-1", "B", storage);
    expect(readRememberedAskLocation("ws-1", storage)).toBeNull();
    rememberAskLocation("ws-1", "C", storage);
    forgetAskLocation("ws-1", "B", storage);
    expect(readRememberedAskLocation("ws-1", storage)).toBe("C");
    expect(() => forgetAskLocation("ws-1", "C", { ...throwingStorage, getItem: () => "C" })).not.toThrow();
  });

  it("storage that throws reads null and saving does not throw", () => {
    expect(readRememberedLocation("ws-1", throwingStorage)).toBeNull();
    expect(() => rememberLocation("ws-1", "accounts/1/locations/2", throwingStorage)).not.toThrow();
  });

  it("no storage at all (the server, a test) reads null", () => {
    expect(readRememberedLocation("ws-1", null)).toBeNull();
    expect(() => rememberLocation("ws-1", "x", null)).not.toThrow();
  });
});
