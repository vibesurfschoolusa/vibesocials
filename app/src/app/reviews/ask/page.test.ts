import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ context: vi.fn(), load: vi.fn(), connection: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: m.context }));
vi.mock("@/server/reviewAsks", () => ({ loadReviewAsks: m.load }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findFirst: m.connection } } }));
vi.mock("./ask-view", () => ({ AskView: () => null }));

import AskPage, { metadata } from "./page";

type Element = { key: string; props: Record<string, unknown> };
const context = (name: string, role = "owner") => ({ user: { id: "u1" }, workspace: { id: "ws-1", name }, role });

beforeEach(() => {
  m.context.mockReset().mockResolvedValue(context("Vibe Surf School"));
  m.load.mockReset().mockResolvedValue({ asks: [], askedLast30Days: 0 });
  m.connection.mockReset().mockResolvedValue({ metadata: { locationName: " accounts/1/locations/2 ", locationTitle: " Surf Beach " } });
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

  it("a member may use it, and a name sign-up gave is not the business's", async () => {
    m.context.mockResolvedValue(context("Sam's workspace", "member"));
    expect(((await AskPage()) as unknown as Element).props).toMatchObject({ businessName: null, isMember: true });
  });

  it("passes the location saved in Settings, and only that of the connection", async () => {
    expect(((await AskPage()) as unknown as Element).props.savedLocation).toEqual({ id: "accounts/1/locations/2", title: "Surf Beach" });
    expect(m.connection).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "google_business_profile" },
      select: { metadata: true },
    });
    m.connection.mockResolvedValue({ metadata: { locationName: "STORE-7" } });
    expect(((await AskPage()) as unknown as Element).props.savedLocation).toEqual({ id: "STORE-7", title: null });
    for (const none of [null, { metadata: null }, { metadata: { locationTitle: "x" } }]) {
      m.connection.mockResolvedValue(none);
      expect(((await AskPage()) as unknown as Element).props.savedLocation).toBeNull();
    }
  });
});
