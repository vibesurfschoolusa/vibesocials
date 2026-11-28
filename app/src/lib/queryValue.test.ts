import { describe, expect, it } from "vitest";

import { firstQueryValue } from "./queryValue";

describe("firstQueryValue", () => {
  it("a string as is", () => {
    expect(firstQueryValue("linkedin_connected")).toBe("linkedin_connected");
    expect(firstQueryValue("")).toBe("");
  });

  it("an array's first value", () => {
    expect(firstQueryValue(["a", "b"])).toBe("a");
  });

  it("an empty array or nothing reads as absent", () => {
    expect(firstQueryValue([])).toBeNull();
    expect(firstQueryValue(undefined)).toBeNull();
  });
});
