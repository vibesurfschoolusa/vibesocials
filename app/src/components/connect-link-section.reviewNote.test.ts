import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R88-A: the connect link's note reads lib/platformApproval.ts, and its list
 * reads right with 3, 2, 1 or 0 platforms still reviewing (the owner removes
 * one from the list as each approves).
 */
const h = vi.hoisted(() => ({ reviewing: ["linkedin", "tiktok"] as string[] }));

vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/platformApproval", () => ({
  appReviewOpen: (platform: string, mode?: { pinterestTestMode: boolean }) =>
    platform === "pinterest" ? (mode?.pinterestTestMode ?? true) : h.reviewing.includes(platform),
}));

import { clientLinkReviewNote, ConnectLinkSectionView, type ConnectLinkViewProps } from "./connect-link-section";

const META = "Anyone can connect Facebook and Instagram.";

beforeEach(() => {
  h.reviewing = ["linkedin", "tiktok"];
});

describe("the connect link's review note", () => {
  it("three reviewing: LinkedIn, TikTok and Pinterest are", () => {
    expect(clientLinkReviewNote(["tiktok", "pinterest"], true)).toBe(
      `${META} LinkedIn, TikTok and Pinterest are still reviewing this app, so they may refuse your client until they approve it.`,
    );
  });

  it("two reviewing: LinkedIn and TikTok are", () => {
    expect(clientLinkReviewNote(["tiktok", "pinterest"], false)).toBe(
      `${META} LinkedIn and TikTok are still reviewing this app, so they may refuse your client until they approve it.`,
    );
  });

  it("one reviewing: TikTok is, and it may refuse", () => {
    h.reviewing = ["tiktok"];
    expect(clientLinkReviewNote(["tiktok", "pinterest"], false)).toBe(
      `${META} TikTok is still reviewing this app, so it may refuse your client until it approves it.`,
    );
  });

  it("one reviewing: Pinterest alone, in test mode and offered", () => {
    h.reviewing = [];
    expect(clientLinkReviewNote(["tiktok", "pinterest"], true)).toBe(
      `${META} Pinterest is still reviewing this app, so it may refuse your client until it approves it.`,
    );
  });

  it("none reviewing: no note at all", () => {
    h.reviewing = [];
    expect(clientLinkReviewNote(["tiktok", "pinterest"], false)).toBeNull();
  });

  it("none reviewing: the card shows no note, and nothing reads 'undefined'", () => {
    h.reviewing = [];
    const props: ConnectLinkViewProps = {
      available: ["tiktok", "instagram"],
      link: null,
      selected: ["tiktok"],
      busy: false,
      onToggle: () => {},
      onCreate: () => {},
      onCopy: () => {},
      onReplace: () => {},
      onTurnOff: () => {},
      pinterestTestMode: false,
    };
    const html = renderToStaticMarkup(createElement(ConnectLinkSectionView, props));
    expect(html).not.toContain("still reviewing");
    expect(html).not.toContain(META);
    expect(html).not.toContain("undefined");
  });
});
