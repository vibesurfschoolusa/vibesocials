import { describe, expect, it } from "vitest";

import { askLocations, chosenLocation } from "./ask-location";

const A = "accounts/1/locations/1";
const B = "accounts/1/locations/2";
const listed = (name: string, title: string, over: { storeCode?: string; watched?: false } = {}) => ({ name, locationName: title, title, ...over });
const both = [listed(A, "Beach"), listed(B, "Harbour")];
const names = (options: { name: string }[]) => options.map((option) => option.name);

describe("askLocations", () => {
  it("offers the watched ones in the list's order, and the saved one though it isn't watched", () => {
    const three = [listed(A, "Beach", { watched: false }), listed(B, "Harbour"), listed("accounts/2/locations/9", "Another client", { watched: false })];
    expect(names(askLocations(three, { id: A, title: "Beach" }))).toEqual([A, B]);
    expect(names(askLocations(three, null))).toEqual([B]);
  });

  it("a saved store code: the one location with it goes by the saved name", () => {
    const options = askLocations([listed(A, "Beach", { storeCode: "S7" }), listed(B, "Harbour")], { id: "S7", title: null });
    expect(options.map(({ name, title }) => [name, title])).toEqual([["S7", "Beach"], [B, "Harbour"]]);
  });

  it("two locations with the saved store code: neither is taken for it", () => {
    const options = askLocations([listed(A, "Beach", { storeCode: "S7" }), listed(B, "Harbour", { storeCode: "S7" })], { id: "S7", title: null });
    expect(names(options)).toEqual([A, B]);
    expect(chosenLocation(options, "S7", null)).toBeNull();
  });

  it("a saved one Google didn't list can still be asked for, as before there was a choice", () => {
    expect(askLocations([listed(B, "Harbour")], { id: A, title: "Beach" }).map(({ name, title }) => [name, title])).toEqual([[B, "Harbour"], [A, "Beach"]]);
    expect(askLocations([listed(B, "Harbour")], { id: A, title: null })[1].title).toBe("The location saved in Settings");
  });
});

describe("chosenLocation", () => {
  const options = askLocations(both, { id: B, title: null });
  it.each([
    ["the remembered one", options, B, A, A],
    ["the saved one, when the remembered one is no longer offered", options, B, "accounts/1/locations/9", B],
    ["none, when that one is gone and none is saved: never another without asking", options, null, "accounts/1/locations/9", null],
    ["the only one", [both[0]], null, null, A],
    ["none, for the person to choose", options, null, null, null],
  ])("%s", (_label, offered, saved, remembered, chosen) => {
    expect(chosenLocation(offered, saved, remembered)).toBe(chosen);
  });
});
