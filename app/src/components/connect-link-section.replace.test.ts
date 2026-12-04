import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

import { connectLinkCreateBody } from "./connect-link-section";

/**
 * R79-O: Create and Replace send the link the panel shows (`replacesId`, null
 * for none), so the route never turns off a newer link a co-owner made.
 */
describe("Create and Replace: pinned to the link shown", () => {
  const LINK = {
    id: "link-1",
    url: "https://app.example.com/c/OLD",
    platforms: ["tiktok" as const],
    expiresAt: "2026-11-28T10:00:00.000Z",
    lastUsedAt: null,
    createdAt: "2026-11-14T10:00:00.000Z",
  };

  it("Replace sends the shown link's id", () => {
    expect(connectLinkCreateBody("ws-1", ["tiktok"], LINK)).toEqual({ workspaceId: "ws-1", platforms: ["tiktok"], replacesId: "link-1" });
  });

  it("Create with no link shown sends null", () => {
    expect(connectLinkCreateBody("ws-1", ["tiktok"], null)).toEqual({ workspaceId: "ws-1", platforms: ["tiktok"], replacesId: null });
  });

  it("a link without an id (an older answer): no replacesId, as before", () => {
    const { id: _id, ...older } = LINK;
    void _id;
    expect(connectLinkCreateBody("ws-1", ["tiktok"], older)).toEqual({ workspaceId: "ws-1", platforms: ["tiktok"] });
  });
});
