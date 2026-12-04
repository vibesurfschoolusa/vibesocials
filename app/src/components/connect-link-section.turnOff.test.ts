import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { changeConnectLink, connectLinkTurnOffBody } from "./connect-link-section";

/**
 * R78-E: Turn off sends the id of the link the panel shows, so a panel left
 * open never turns off the link a co-owner just sent a client; a link replaced
 * since answers LINK_REPLACED, which the panel reads to show the current one.
 */
describe("Turn off: only the link shown", () => {
  const LINK = {
    id: "link-1",
    url: "https://app.example.com/c/OLD",
    platforms: ["tiktok" as const],
    expiresAt: "2026-11-28T10:00:00.000Z",
    lastUsedAt: null,
    createdAt: "2026-11-14T10:00:00.000Z",
  };

  it("sends the shown link's id with the page's workspace", () => {
    expect(connectLinkTurnOffBody("ws-1", LINK)).toEqual({ workspaceId: "ws-1", id: "link-1" });
  });

  it("a link without an id (an older answer): the workspace only, as before", () => {
    const { id: _id, ...older } = LINK;
    void _id;
    expect(connectLinkTurnOffBody("ws-1", older)).toEqual({ workspaceId: "ws-1" });
    expect(connectLinkTurnOffBody("ws-1", null)).toEqual({ workspaceId: "ws-1" });
  });

  it("replaced since: the refusal carries its code, and nothing is announced", async () => {
    const announce = vi.fn();
    const error = "This link was already replaced by a newer one, which still works. Check the link shown now, then turn it off if you meant to.";
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error, code: "LINK_REPLACED" }), { status: 409 }));
    await expect(
      changeConnectLink(fetchImpl as unknown as typeof fetch, "DELETE", { workspaceId: "ws-1", id: "link-1" }, announce, () => true),
    ).resolves.toEqual({ ok: false, error, code: "LINK_REPLACED" });
    expect(announce).not.toHaveBeenCalled();
  });
});
