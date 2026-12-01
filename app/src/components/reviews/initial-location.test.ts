import { describe, expect, it } from "vitest";

import { initialLocation } from "./initial-location";
import type { Location } from "./types";

const loc = (name: string): Location => ({ name, locationName: name, title: name });
const SAVED = "accounts/1/locations/2";

// Go-live check 2026-11-11: /reviews made the owner pick the location on every
// visit although Settings holds the one posts go to.
describe("initialLocation", () => {
  it("opens with the saved location when it is one of the listed ones", () => {
    expect(initialLocation([loc("accounts/1/locations/9"), loc(SAVED)], SAVED)).toBe(SAVED);
  });

  it("asks as today when the saved location is not listed", () => {
    expect(initialLocation([loc("accounts/1/locations/8"), loc("accounts/1/locations/9")], SAVED)).toBeNull();
    // ... and still takes the only one there is, as today.
    expect(initialLocation([loc("accounts/1/locations/9")], SAVED)).toBe("accounts/1/locations/9");
  });

  it("asks as today with no saved location", () => {
    expect(initialLocation([loc("a"), loc("b")], null)).toBeNull();
    expect(initialLocation([loc("a")], null)).toBe("a");
  });

  it("chooses nothing when the list did not load", () => {
    expect(initialLocation([], SAVED)).toBeNull();
  });

  // R27 client-journey L2: Settings can hold a store code (Advanced).
  it("opens with the one listed location whose store code is the saved value", () => {
    const withCode = (name: string, storeCode: string | null): Location => ({ ...loc(name), storeCode });
    expect(initialLocation([withCode("a", "STORE-11"), withCode("b", "STORE-12")], "STORE-12")).toBe("b");
  });

  it("asks when two listed locations share the saved store code", () => {
    const withCode = (name: string, storeCode: string | null): Location => ({ ...loc(name), storeCode });
    expect(initialLocation([withCode("a", "STORE-12"), withCode("b", "STORE-12")], "STORE-12")).toBeNull();
  });
});

// WA (30 Nov): the page opens where the owner was sent (?location=), else
// where they last were, else the saved location.
describe("initialLocation with a link's location and a remembered pick", () => {
  const A = "accounts/1/locations/a";
  const B = "accounts/1/locations/b";
  const C = "accounts/1/locations/c";
  const listed = [loc(A), loc(B), loc(C)];

  it("?location= wins when the login lists it", () => {
    expect(initialLocation(listed, A, { asked: C, remembered: B })).toBe(C);
  });

  it("a ?location= the login doesn't list is passed over", () => {
    expect(initialLocation(listed, A, { asked: "accounts/9/locations/9", remembered: B })).toBe(B);
  });

  it("the remembered pick comes next, then the saved location", () => {
    expect(initialLocation(listed, A, { remembered: B })).toBe(B);
    expect(initialLocation(listed, A, { remembered: null })).toBe(A);
  });

  it("a remembered location no longer listed falls back to the saved one, then the first listed", () => {
    expect(initialLocation(listed, B, { remembered: "accounts/9/locations/gone" })).toBe(B);
    expect(initialLocation(listed, null, { remembered: "accounts/9/locations/gone" })).toBe(A);
    expect(initialLocation(listed, "accounts/9/locations/old", { remembered: "accounts/9/locations/gone" })).toBe(A);
  });
});
