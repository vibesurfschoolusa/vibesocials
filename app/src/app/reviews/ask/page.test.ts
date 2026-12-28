import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ context: vi.fn(), load: vi.fn(), name: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: m.context }));
vi.mock("@/server/reviewAsks", () => ({ loadReviewAsks: m.load }));
vi.mock("@/server/businessName", () => ({ readBusinessName: m.name }));
vi.mock("./ask-view", () => ({ AskView: () => null }));

import AskPage, { metadata } from "./page";

type Element = { key: string; props: Record<string, unknown> };
const context = (name: string, role = "owner") => ({ user: { id: "u1" }, workspace: { id: "ws-1", name }, role });

beforeEach(() => {
  m.context.mockReset().mockResolvedValue(context("Vibe Surf School"));
  m.load.mockReset().mockResolvedValue({ asks: [], askedLast30Days: 0 });
  m.name.mockReset().mockResolvedValue("Vibe Surf School");
});

describe("AskPage", () => {
  it("has its title", () => {
    expect(metadata.title).toBe("Ask for a review | Vibe Socials");
  });

  it("sends a signed-out visitor to log in and back here", async () => {
    m.context.mockResolvedValue(null);
    await expect(AskPage()).rejects.toThrow("REDIRECT /login?callbackUrl=%2Freviews%2Fask");
    expect(m.load).not.toHaveBeenCalled();
  });

  it("loads the open workspace's list and is keyed by the workspace", async () => {
    const element = (await AskPage()) as unknown as Element;
    expect(m.load).toHaveBeenCalledWith("ws-1", expect.any(Date));
    expect(element.key).toBe("ws-1");
    expect(element.props).toMatchObject({ workspaceId: "ws-1", businessName: "Vibe Surf School", isMember: false, asks: [], askedLast30Days: 0 });
    // The list was read as of this moment; the page counts its days from it.
    expect(element.props.loadedAt).toBe(m.load.mock.calls[0][1].toISOString());
  });

  it("a member may use it, and the message names the business as customers know it", async () => {
    m.context.mockResolvedValue(context("Sam's workspace", "member"));
    expect(((await AskPage()) as unknown as Element).props).toMatchObject({ businessName: "Vibe Surf School", isMember: true });
    expect(m.name).toHaveBeenCalledWith({ id: "ws-1", name: "Sam's workspace" });
    m.name.mockResolvedValue(null);
    expect(((await AskPage()) as unknown as Element).props).toMatchObject({ businessName: null });
  });
});
