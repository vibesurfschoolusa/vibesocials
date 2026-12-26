import { describe, expect, it } from "vitest";

import { googleLocationMissing } from "./googleLocation";

describe("googleLocationMissing", () => {
  it.each([null, undefined, {}, { locationName: null }, { locationName: "  " }])("is true for Google with %j", (metadata) => {
    expect(googleLocationMissing({ platform: "google_business_profile", metadata })).toBe(true);
  });
  it("is false once a location is chosen, and for every other platform", () => {
    expect(googleLocationMissing({ platform: "google_business_profile", metadata: { locationName: "accounts/1/locations/2" } })).toBe(false);
    expect(googleLocationMissing({ platform: "instagram", metadata: null })).toBe(false);
  });
});
