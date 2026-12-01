import { describe, expect, it } from "vitest";

import { readRememberedLocation, rememberLocation } from "./remembered-location";

/** A Storage stand-in: a Map, or one whose every call throws (a private window, blocked site data). */
function memoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const map = new Map<string, string>();
  return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => void map.set(key, value) };
}
const throwingStorage: Pick<Storage, "getItem" | "setItem"> = {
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

  it("storage that throws reads null and saving does not throw", () => {
    expect(readRememberedLocation("ws-1", throwingStorage)).toBeNull();
    expect(() => rememberLocation("ws-1", "accounts/1/locations/2", throwingStorage)).not.toThrow();
  });

  it("no storage at all (the server, a test) reads null", () => {
    expect(readRememberedLocation("ws-1", null)).toBeNull();
    expect(() => rememberLocation("ws-1", "x", null)).not.toThrow();
  });
});
