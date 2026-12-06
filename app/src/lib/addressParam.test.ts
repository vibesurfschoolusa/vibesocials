import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { addressHas, dropAddressParam } from "./addressParam";

/**
 * R111-N fix round 2: a hand-off in the address (?media=, ?mediaItemId=,
 * ?shared=) is taken only while the live address still names it, and is
 * dropped with a null history state, so Next's patched replaceState updates
 * its router too (a state carrying Next's own flag skips that).
 */

let address: string;
let calls: { state: unknown; url: string }[];

beforeEach(() => {
  address = "http://localhost/posts/bulk?media=m1,m2&utm=x#top";
  calls = [];
  vi.stubGlobal("window", {
    location: {
      get href() {
        return address;
      },
    },
    history: {
      state: { __NA: true },
      replaceState: (state: unknown, _title: string, url: string) => {
        calls.push({ state, url });
        address = new URL(url, address).href;
      },
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("addressHas", () => {
  it("reads the live address, not what the page was rendered with", () => {
    expect(addressHas("media")).toBe(true);
    expect(addressHas("mediaItemId")).toBe(false);
    address = "http://localhost/posts/bulk";
    expect(addressHas("media")).toBe(false);
  });
});

describe("dropAddressParam", () => {
  it("removes only that parameter, keeps the rest and the hash, with a null state", () => {
    dropAddressParam("media");
    expect(calls).toEqual([{ state: null, url: "/posts/bulk?utm=x#top" }]);
    expect(addressHas("media")).toBe(false);
  });

  it("does nothing when the address doesn't name it", () => {
    dropAddressParam("shared");
    expect(calls).toEqual([]);
  });
});
