import { NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// WA (30 Nov): the owner's "Watch reviews at" choice, saved on the Google
// connection's metadata without touching the location or the alert markers.
const { requireOwnerContextMock, findFirstMock, findUniqueMock, updateMock, listMock, rateLimitMock } = vi.hoisted(() => ({
  requireOwnerContextMock: vi.fn(),
  findFirstMock: vi.fn(),
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(),
  listMock: vi.fn(),
  rateLimitMock: vi.fn(),
}));

vi.mock("@/lib/workspace", () => ({ requireOwnerContext: requireOwnerContextMock }));
vi.mock("@/lib/db", () => ({
  prisma: { socialConnection: { findFirst: findFirstMock, findUnique: findUniqueMock, update: updateMock } },
}));
vi.mock("../gbpLocations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gbpLocations")>()),
  listGbpLocations: listMock,
  googleRouteRateLimit: rateLimitMock,
}));

import { GET, POST, WATCH_NONE_MESSAGE } from "./route";

const CONTEXT = { user: { id: "user-1" }, workspace: { id: "ws-1" }, role: "owner" as const };
const A = "accounts/1/locations/2";
const B = "accounts/1/locations/3";
const C = "locations/4";
const LISTED = [A, B, C].map((resourceName) => ({ resourceName, title: resourceName, storeCode: null, address: null, accountName: "V" }));
/** The metadata as it is NOW (an alert run wrote its markers after the first read). */
const NOW = {
  locationName: A,
  locationTitle: "Main",
  reviewsSeenThrough: "2026-11-29T00:00:00Z",
  reviewsSeenFor: A,
  reviewsCheckedAt: "2026-11-30T00:00:00Z",
};

const post = (body: Record<string, unknown>) =>
  POST(
    new Request("http://localhost/api/connections/google_business_profile/watched-locations", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-1", ...body }),
    }),
  );
const get = (query = "?workspaceId=ws-1") =>
  GET(new Request(`http://localhost/api/connections/google_business_profile/watched-locations${query}`));

beforeEach(() => {
  vi.clearAllMocks();
  requireOwnerContextMock.mockResolvedValue(CONTEXT);
  rateLimitMock.mockResolvedValue(null);
  findFirstMock.mockResolvedValue({ id: "conn-1", metadata: { locationName: A } });
  findUniqueMock.mockResolvedValue({ metadata: NOW });
  listMock.mockResolvedValue({ ok: true, locations: LISTED, complete: true, refusedOnly: false });
  updateMock.mockImplementation(async (args: { data: { metadata: unknown } }) => ({ id: "conn-1", metadata: args.data.metadata }));
});

describe("POST .../watched-locations", () => {
  it("saving a subset stores it in listing order, merged onto the metadata as it is now", async () => {
    const res = await post({ watchedLocations: [C, A] });

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ ok: true, watchedLocations: [A, C] });
    expect(findUniqueMock).toHaveBeenCalledWith({ where: { id: "conn-1" }, select: { metadata: true } });
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "conn-1" },
      data: { metadata: { ...NOW, watchedLocations: [A, C] } },
    });
  });

  it("ticking every listed location stores null (all, so new ones are included later)", async () => {
    const res = await post({ watchedLocations: [A, B, C] });

    await expect(res.json()).resolves.toEqual({ ok: true, watchedLocations: null });
    expect(updateMock.mock.calls[0][0].data.metadata).toEqual({ ...NOW, watchedLocations: null });
  });

  // R72 RC1: a listing Google sent only in part must not turn "every name I can
  // see is ticked" into "all", which would silently watch the unseen ones too.
  it("an incomplete listing with every listed location ticked stores the names, not null", async () => {
    listMock.mockResolvedValue({ ok: true, locations: LISTED, complete: false, refusedOnly: false });
    const res = await post({ watchedLocations: [A, B, C] });

    await expect(res.json()).resolves.toEqual({ ok: true, watchedLocations: [A, B, C] });
    expect(updateMock.mock.calls[0][0].data.metadata).toEqual({ ...NOW, watchedLocations: [A, B, C] });
  });

  it("a complete listing with a subset ticked stores the names", async () => {
    const res = await post({ watchedLocations: [B] });

    await expect(res.json()).resolves.toEqual({ ok: true, watchedLocations: [B] });
  });

  it("an empty list is refused with a plain sentence", async () => {
    const res = await post({ watchedLocations: [] });

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: WATCH_NONE_MESSAGE });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it.each([
    ["not a list", "accounts/1/locations/2"],
    ["non-strings", [A, 4]],
    ["missing", undefined],
  ])("a body that is %s is refused", async (_label, watchedLocations) => {
    const res = await post({ watchedLocations });

    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a name the login doesn't list is refused", async () => {
    const res = await post({ watchedLocations: [A, "accounts/9/locations/9"] });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/Fetch locations from Google/);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a member is refused (403) before anything is read", async () => {
    requireOwnerContextMock.mockResolvedValue(NextResponse.json({ error: "Forbidden" }, { status: 403 }));

    const res = await post({ watchedLocations: [A] });

    expect(res.status).toBe(403);
    expect(findFirstMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("another workspace's id is refused", async () => {
    const res = await post({ workspaceId: "ws-other", watchedLocations: [A] });

    expect(res.status).toBe(409);
    expect(listMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a rate-limited caller is refused before Google is asked", async () => {
    rateLimitMock.mockResolvedValue(NextResponse.json({ error: "Too many tries" }, { status: 429 }));

    const res = await post({ watchedLocations: [A] });

    expect(res.status).toBe(429);
    expect(listMock).not.toHaveBeenCalled();
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("the listing failing is its answer, and nothing is written", async () => {
    listMock.mockResolvedValue({ ok: false, response: NextResponse.json({ error: "x" }, { status: 503 }) });

    const res = await post({ watchedLocations: [A] });

    expect(res.status).toBe(503);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("the connection gone by the write: nothing written", async () => {
    findUniqueMock.mockResolvedValue(null);

    const res = await post({ watchedLocations: [A] });

    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe("GET .../watched-locations", () => {
  it("answers the saved choice, null meaning all, without asking Google", async () => {
    findFirstMock.mockResolvedValue({ id: "conn-1", metadata: { locationName: A, watchedLocations: [B] } });
    await expect((await get()).json()).resolves.toEqual({ watchedLocations: [B] });

    findFirstMock.mockResolvedValue({ id: "conn-1", metadata: { locationName: A } });
    await expect((await get()).json()).resolves.toEqual({ watchedLocations: null });
    expect(listMock).not.toHaveBeenCalled();
  });

  it("is owner-only and refuses another workspace", async () => {
    requireOwnerContextMock.mockResolvedValueOnce(NextResponse.json({ error: "Forbidden" }, { status: 403 }));
    expect((await get()).status).toBe(403);
    expect((await get("?workspaceId=ws-other")).status).toBe(409);
  });
});

// R78-E: the save carries the choice the form last read (`baseWatchedLocations`);
// a choice another owner saved since is never overwritten unseen.
describe("POST .../watched-locations: only over the choice the page read", () => {
  const CHANGED =
    "The locations to watch were changed somewhere else. Press Fetch locations from Google to see them, then make your change again.";

  it("the stored choice is the one read: saved", async () => {
    findUniqueMock.mockResolvedValue({ metadata: { ...NOW, watchedLocations: [A, B] } });
    const res = await post({ watchedLocations: [C], baseWatchedLocations: [B, A] });
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledTimes(1);
  });

  it("changed since it was read: 409 with the sentence, nothing written", async () => {
    findUniqueMock.mockResolvedValue({ metadata: { ...NOW, watchedLocations: [A, B] } });
    const res = await post({ watchedLocations: [C], baseWatchedLocations: [A] });
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: CHANGED });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("all read, all stored (no list, an empty one or a bad one): the same thing", async () => {
    for (const stored of [undefined, null, [], "all"]) {
      updateMock.mockClear();
      findUniqueMock.mockResolvedValue({ metadata: { ...NOW, watchedLocations: stored } });
      const res = await post({ watchedLocations: [C], baseWatchedLocations: null });
      expect(res.status).toBe(200);
      expect(updateMock).toHaveBeenCalledTimes(1);
    }
  });

  it("all read, a list stored since: 409", async () => {
    findUniqueMock.mockResolvedValue({ metadata: { ...NOW, watchedLocations: [B] } });
    const res = await post({ watchedLocations: [C], baseWatchedLocations: null });
    expect(res.status).toBe(409);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("a baseline that is not a list or null is refused", async () => {
    const res = await post({ watchedLocations: [C], baseWatchedLocations: 7 });
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("no baseline (an older open page): saved as before", async () => {
    findUniqueMock.mockResolvedValue({ metadata: { ...NOW, watchedLocations: [B] } });
    const res = await post({ watchedLocations: [C] });
    expect(res.status).toBe(200);
  });
});
