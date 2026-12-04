import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * R89-F 1: TikTok's Switch account steps ask for a private account only while
 * TikTok is still reviewing the app (lib/platformApproval.ts). On approval day
 * a business account must not be told to go private.
 */
const h = vi.hoisted(() => ({ reviewing: ["linkedin", "tiktok"] as string[] }));

vi.mock("@/lib/platformApproval", () => ({
  appReviewOpen: (platform: string, mode?: { pinterestTestMode: boolean }) =>
    platform === "pinterest" ? (mode?.pinterestTestMode ?? true) : h.reviewing.includes(platform),
}));
vi.mock("./linkedin-account-dialog", () => ({ LinkedInAccountDialog: () => null }));
vi.mock("@/components/ui/dialog", async () => {
  const { createElement: el, Fragment } = await import("react");
  const pass = ({ children }: { children?: unknown }) => el(Fragment, null, children as never);
  return {
    Dialog: pass,
    DialogBody: pass,
    DialogDescription: () => null,
    DialogFooter: () => null,
    DialogHeader: () => null,
    DialogTitle: () => null,
    ConfirmDialog: () => null,
  };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock("@/components/ui/toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }));

import { ConnectionActions } from "./connection-actions";

function tiktokRow(): string {
  return renderToStaticMarkup(
    createElement(ConnectionActions, { platform: "tiktok", workspaceId: "ws-1", isConnected: true }),
  ).replace(/<!-- -->/g, "");
}

const SIGN_IN_PRIVATE = "Sign in with your private TikTok account.";
const MUST_BE_PRIVATE = /Your account must be set to\s*<span[^>]*>Private<\/span> in TikTok\s*settings\./;

beforeEach(() => {
  h.reviewing = ["linkedin", "tiktok"];
});

describe("TikTok Switch account: the private-account lines", () => {
  it("TikTok still reviewing: both lines show", () => {
    const html = tiktokRow();
    expect(html).toContain(SIGN_IN_PRIVATE);
    expect(html).toMatch(MUST_BE_PRIVATE);
  });

  it("TikTok approved: neither line shows, and the sign-in step stays", () => {
    h.reviewing = ["linkedin"];
    const html = tiktokRow();
    expect(html).not.toContain(SIGN_IN_PRIVATE);
    expect(html).not.toMatch(/Private/);
    expect(html).toContain("Sign in with your TikTok account.");
  });
});
