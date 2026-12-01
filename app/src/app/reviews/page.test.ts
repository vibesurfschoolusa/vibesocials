import { beforeEach, describe, expect, it, vi } from "vitest";

const { getWorkspaceContextMock, findFirstMock } = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  findFirstMock: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`REDIRECT ${url}`);
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
vi.mock("@/lib/db", () => ({ prisma: { socialConnection: { findFirst: findFirstMock } } }));
vi.mock("./reviews-view", () => ({ ReviewsView: () => null }));

import ReviewsPage from "./page";

type Element = { props: { savedLocation: string | null } };

beforeEach(() => {
  getWorkspaceContextMock.mockReset();
  findFirstMock.mockReset();
  getWorkspaceContextMock.mockResolvedValue({ user: { id: "u1" }, workspace: { id: "ws-1" }, role: "owner" });
});

// Go-live check 2026-11-11: the view opens with the location Settings holds.
describe("ReviewsPage", () => {
  it("passes the workspace's saved Google location, read for this workspace only", async () => {
    findFirstMock.mockResolvedValue({ metadata: { locationName: "accounts/1/locations/2", accessToken: "x" } });
    const element = (await ReviewsPage()) as Element;
    expect(element.props.savedLocation).toBe("accounts/1/locations/2");
    const query = findFirstMock.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "ws-1", platform: "google_business_profile" });
    expect(query.select).toEqual({ metadata: true });
  });

  it("passes null without a connection or a saved location", async () => {
    findFirstMock.mockResolvedValue(null);
    expect(((await ReviewsPage()) as Element).props.savedLocation).toBeNull();
    findFirstMock.mockResolvedValue({ metadata: {} });
    expect(((await ReviewsPage()) as Element).props.savedLocation).toBeNull();
  });

  // R12 L1: the view offers connect steps only to an owner; the role is the server's.
  it("tells the view whether the viewer is a member, from the workspace context", async () => {
    findFirstMock.mockResolvedValue(null);
    expect(((await ReviewsPage()) as unknown as { props: { isMember: boolean } }).props.isMember).toBe(false);
    getWorkspaceContextMock.mockResolvedValue({ user: { id: "u1" }, workspace: { id: "ws-1" }, role: "member" });
    expect(((await ReviewsPage()) as unknown as { props: { isMember: boolean } }).props.isMember).toBe(true);
  });

  it("still sends a signed-out visitor to login", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    await expect(ReviewsPage()).rejects.toThrow("REDIRECT /login?callbackUrl=%2Freviews");
  });
});

// F1 round 2: a workspace switch (router.refresh keeps client state) must not
// carry the previous workspace's selection and reviews over. Keyed by the
// workspace, as Settings does: same key keeps state, a new key remounts.
describe("ReviewsPage — keyed by workspace", () => {
  it("keeps the same key for the same workspace, so a re-render keeps its state", async () => {
    findFirstMock.mockResolvedValue(null);
    const first = (await ReviewsPage()) as unknown as { key: string | null };
    const again = (await ReviewsPage()) as unknown as { key: string | null };
    expect(first.key).toBe("ws-1");
    expect(again.key).toBe(first.key);
  });

  it("gives another workspace a new key and its own saved location", async () => {
    getWorkspaceContextMock.mockResolvedValue({ user: { id: "u1" }, workspace: { id: "ws-2" }, role: "owner" });
    findFirstMock.mockResolvedValue({ metadata: { locationName: "accounts/9/locations/9" } });
    const element = (await ReviewsPage()) as unknown as Element & { key: string | null };
    expect(element.key).toBe("ws-2");
    expect(element.props.savedLocation).toBe("accounts/9/locations/9");
    expect(findFirstMock.mock.calls[0][0].where.workspaceId).toBe("ws-2");
  });
});

describe("ReviewsPage metadata", () => {
  it("has the page title", async () => {
    const { metadata } = await import("./page");
    expect(metadata.title).toBe("Reviews | Vibe Socials");
  });
});

// WA (30 Nov): the dashboard links an owner to /reviews?location=<name>; a
// member reads the saved location only (R25), so the link is not passed on.
describe("ReviewsPage: ?location=", () => {
  type Asked = { props: { askedLocation: string | null } };
  const withQuery = (query: Record<string, string | string[] | undefined>) =>
    ReviewsPage({ searchParams: Promise.resolve(query) }) as Promise<unknown> as Promise<Asked>;

  beforeEach(() => findFirstMock.mockResolvedValue({ metadata: { locationName: "accounts/1/locations/2" } }));

  it("passes an owner's asked location to the view", async () => {
    expect((await withQuery({ location: "accounts/1/locations/7" })).props.askedLocation).toBe("accounts/1/locations/7");
  });

  it("a member's is ignored", async () => {
    getWorkspaceContextMock.mockResolvedValue({ user: { id: "u1" }, workspace: { id: "ws-1" }, role: "member" });
    expect((await withQuery({ location: "accounts/1/locations/7" })).props.askedLocation).toBeNull();
  });

  it("none, or a repeated one, passes null", async () => {
    expect((await withQuery({})).props.askedLocation).toBeNull();
    expect((await withQuery({ location: ["a", "b"] })).props.askedLocation).toBeNull();
    expect(((await ReviewsPage()) as unknown as Asked).props.askedLocation).toBeNull();
  });
});
