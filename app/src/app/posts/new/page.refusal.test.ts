import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 2026-11-30: Create is told whether the workspace's last settled TikTok post
// was refused because the account is public; only that boolean reaches the form.
const h = vi.hoisted(() => ({ getWorkspaceContext: vi.fn(), refused: vi.fn(), warn: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: h.warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: h.getWorkspaceContext }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/server/lastPublicAccountRefusal", () => ({ lastTikTokPostRefusedForPublicAccount: h.refused }));
vi.mock("@/components/create-post-form", () => ({
  CreatePostForm: ({ lastPublicPostRefused }: { lastPublicPostRefused?: boolean }) =>
    createElement("form", { "data-refused": String(lastPublicPostRefused) }),
}));

import NewPostPage from "./page";

const context = {
  user: { id: "user-1" },
  workspace: { id: "ws-1", companyWebsite: null, defaultHashtags: null, trackWebsiteLinks: false, requireApproval: false },
  role: "owner",
};
const render = async () => renderToStaticMarkup((await NewPostPage()) as ReactElement);

beforeEach(() => {
  h.getWorkspaceContext.mockReset().mockResolvedValue(context);
  h.refused.mockReset();
  h.warn.mockReset();
});

describe("/posts/new passes the last TikTok refusal to the form", () => {
  it.each([true, false])("%s, read for this workspace", async (value) => {
    h.refused.mockResolvedValue(value);
    expect(await render()).toContain(`data-refused="${value}"`);
    expect(h.refused).toHaveBeenCalledWith("ws-1");
  });
});

describe("/posts/new when the notice query fails", () => {
  it("still renders, with the flag false and one warning that carries no customer data", async () => {
    h.refused.mockRejectedValue(new Error("db down for ws-1"));
    expect(await render()).toContain('data-refused="false"');
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("ws-1");
  });
});
