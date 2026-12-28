import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

const m = vi.hoisted(() => ({ context: vi.fn(), limit: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: m.context }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.limit }));
vi.mock("@/server/newReviewCounts", () => ({ readNewReviewCount: m.read }));

import { GET } from "./route";

const get = (query = "?workspaceId=ws-1") => GET(new Request(`http://localhost/api/reviews/new-count${query}`));

beforeEach(() => {
  m.context.mockReset().mockResolvedValue(makeWorkspaceContext({ role: "member" }));
  m.limit.mockReset().mockResolvedValue({ allowed: true });
  m.read.mockReset().mockResolvedValue({ state: "read", count: 5, atLeast: false });
});

describe("GET /api/reviews/new-count", () => {
  it.each(["owner", "member"] as const)("answers an %s the last 30 days' count of the page's workspace", async (role) => {
    m.context.mockResolvedValue(makeWorkspaceContext({ role }));
    const response = await get();
    expect(await response.json()).toEqual({ state: "read", count: 5, atLeast: false });
    const [workspaceId, reader, window] = m.read.mock.calls[0];
    expect([workspaceId, reader]).toEqual(["ws-1", role]);
    expect(window.end.getTime() - window.start.getTime()).toBe(30 * 86_400_000);
  });

  it("passes on that there is no listing, or that Google couldn't be read", async () => {
    m.read.mockResolvedValueOnce({ state: "none" });
    expect(await (await get()).json()).toEqual({ state: "none" });
    m.read.mockResolvedValueOnce({ state: "problem", problem: "connection" });
    expect(await (await get()).json()).toEqual({ state: "problem", problem: "connection" });
  });

  it("refuses the signed out, another workspace's page and too many tries, without asking Google", async () => {
    m.context.mockResolvedValueOnce(null);
    expect((await get()).status).toBe(401);
    expect((await get("?workspaceId=ws-2")).status).toBe(409);
    expect((await get("")).status).toBe(400);
    m.limit.mockResolvedValueOnce({ allowed: false, retryAfterSeconds: 5 });
    expect((await get()).status).toBe(429);
    expect(m.read).not.toHaveBeenCalled();
  });
});
