import { describe, expect, it } from "vitest";
import { youtubePrivacyFromWorkspace } from "./youtubePrivacy";

describe("youtubePrivacyFromWorkspace", () => {
  it.each([
    [null, "public"],
    [undefined, "public"],
    ["public", "public"],
    ["unlisted", "unlisted"],
    ["private", "private"],
    ["weird", "public"],
  ])("maps %s to %s", (stored, expected) => {
    expect(youtubePrivacyFromWorkspace(stored)).toBe(expected);
  });
});
