import { describe, expect, it } from "vitest";

import { publicAccountRefusalLine } from "./publicAccountRefusalLine";
import { TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT } from "./tiktokPostRules";

describe("publicAccountRefusalLine", () => {
  it("TikTok ticked and the last TikTok post was refused for a public account: the line", () => {
    expect(publicAccountRefusalLine(["instagram", "tiktok"], true)).toBe(TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT);
  });

  it("TikTok not ticked: nothing", () => {
    expect(publicAccountRefusalLine(["instagram"], true)).toBeNull();
  });

  it("no such refusal: nothing", () => {
    expect(publicAccountRefusalLine(["tiktok"], false)).toBeNull();
  });

  it("says what happened and what to do", () => {
    expect(TIKTOK_LAST_POST_PUBLIC_ACCOUNT_TEXT).toBe(
      "TikTok refused your last post because your TikTok account is public. Until TikTok approves Vibe Socials for public posting, it only accepts posts from private accounts. Untick TikTok to post everywhere else, or make the TikTok account private.",
    );
  });
});
