import { NextRequest, NextResponse } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireOwnerContextMock,
  connectionDeleteManyMock,
  metricDeleteManyMock,
  listingMetricDeleteManyMock,
  pendingDeleteManyMock,
  transactionMock,
  getWorkspaceContextMock,
  connectionFindFirstMock,
} = vi.hoisted(() => ({
  getWorkspaceContextMock: vi.fn(),
  connectionFindFirstMock: vi.fn(),
  requireOwnerContextMock: vi.fn(),
  connectionDeleteManyMock: vi.fn(),
  metricDeleteManyMock: vi.fn(),
  listingMetricDeleteManyMock: vi.fn(),
  pendingDeleteManyMock: vi.fn(),
  transactionMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    socialConnection: { deleteMany: connectionDeleteManyMock, findFirst: connectionFindFirstMock },
    postMetric: { deleteMany: metricDeleteManyMock },
    locationMetricDaily: { deleteMany: listingMetricDeleteManyMock },
    pendingConnection: { deleteMany: pendingDeleteManyMock },
    $transaction: transactionMock,
  },
}));

// R100-V: the platform revoke. The module's own rules are in
// server/connections/revokeAtPlatform.test.ts; here, when the route calls it.
const rv = vi.hoisted(() => ({
  steps: [] as string[],
  afterCallbacks: [] as (() => unknown)[],
  connectionsBeingRemoved: vi.fn(),
  revokesAfterRemoval: vi.fn(),
  revokeAtPlatform: vi.fn(),
}));
vi.mock("@/server/connections/revokeAtPlatform", () => ({
  connectionsBeingRemoved: rv.connectionsBeingRemoved,
  revokesAfterRemoval: rv.revokesAfterRemoval,
  revokeAtPlatform: rv.revokeAtPlatform,
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (callback: () => unknown) => {
    rv.steps.push("after registered");
    rv.afterCallbacks.push(callback);
  },
}));

vi.mock("@/lib/workspace", () => ({
  requireOwnerContext: requireOwnerContextMock,
  getWorkspaceContext: getWorkspaceContextMock,
}));

import { DELETE, GET } from "./route";

const CONTEXT = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner" },
  workspace: { id: "ws-1", name: "Acme" },
  role: "owner" as const,
};

function disconnect(platform: string, body: unknown = { workspaceId: "ws-1" }) {
  return DELETE(
    new NextRequest(`http://localhost/api/connections/${platform}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: body === null ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ platform }) } as never,
  );
}

function nothingDeleted() {
  expect(connectionDeleteManyMock).not.toHaveBeenCalled();
  expect(metricDeleteManyMock).not.toHaveBeenCalled();
  expect(listingMetricDeleteManyMock).not.toHaveBeenCalled();
  expect(pendingDeleteManyMock).not.toHaveBeenCalled();
  expect(transactionMock).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  requireOwnerContextMock.mockResolvedValue(CONTEXT);
  // The route builds the deletes, then runs them (alone, or in a transaction).
  connectionDeleteManyMock.mockReturnValue(Promise.resolve({ count: 1 }));
  metricDeleteManyMock.mockReturnValue(Promise.resolve({ count: 4 }));
  listingMetricDeleteManyMock.mockReturnValue(Promise.resolve({ count: 30 }));
  pendingDeleteManyMock.mockReturnValue(Promise.resolve({ count: 0 }));
  // The transaction gets a client whose methods are the same mocks.
  transactionMock.mockImplementation(async (arg: (tx: unknown) => Promise<unknown>) => {
    const result = await arg(TX);
    rv.steps.push("commit");
    return result;
  });
  rv.steps = [];
  rv.afterCallbacks = [];
  rv.connectionsBeingRemoved.mockImplementation(async (tx: unknown) => {
    rv.steps.push(tx === TX ? "read tokens in tx" : "read tokens OUTSIDE tx");
    return [REMOVED];
  });
  connectionDeleteManyMock.mockImplementation(async () => {
    rv.steps.push("delete");
    return { count: 1 };
  });
  rv.revokesAfterRemoval.mockImplementation(async (tx: unknown) => {
    rv.steps.push(tx === TX ? "check shared grant in tx" : "check OUTSIDE tx");
    return [TARGET];
  });
  rv.revokeAtPlatform.mockImplementation(async () => {
    rv.steps.push("revoke");
  });
});

const TX = {
  socialConnection: {
    deleteMany: connectionDeleteManyMock,
    findFirst: connectionFindFirstMock,
    // Read only when a test runs the real revoke rules.
    findMany: vi.fn(),
    findUnique: vi.fn(),
  },
  postMetric: { deleteMany: metricDeleteManyMock },
  locationMetricDaily: { deleteMany: listingMetricDeleteManyMock },
  pendingConnection: { deleteMany: pendingDeleteManyMock },
};
const OLD_TOKEN = "old-refresh-token-value";
const REMOVED = { id: "conn-a", platform: "youtube", workspaceId: "ws-1", refreshToken: OLD_TOKEN };
const TARGET = { connectionId: "conn-a", workspaceId: "ws-1", platform: "youtube", token: OLD_TOKEN };

async function runAfterCallbacks() {
  for (const callback of rv.afterCallbacks) await callback();
}

describe("DELETE /api/connections/[platform]", () => {
  // Review 2026-12-25: a request held open past a demotion disconnected the account anyway.
  it("made a member while the body was still coming: refused, nothing deleted", async () => {
    const request = {
      json: async () => {
        requireOwnerContextMock.mockResolvedValue(NextResponse.json({ error: "Owner only" }, { status: 403 }));
        return { workspaceId: "ws-1" };
      },
    } as unknown as NextRequest;
    const response = await DELETE(request, { params: Promise.resolve({ platform: "tiktok" }) } as never);
    expect(response.status).toBe(403);
    nothingDeleted();
  });

  // R31 security-billing L1: an unfinished account choice holds sealed tokens
  // for every account it offered; the privacy page says Disconnect deletes them.
  it("deletes this workspace's waiting account choices for that platform only, in the same transaction", async () => {
    const response = await disconnect("facebook_page");

    expect(response.status).toBe(200);
    expect(pendingDeleteManyMock).toHaveBeenCalledTimes(1);
    expect(pendingDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "facebook_page" } });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(rv.steps.indexOf("commit")).toBeGreaterThan(rv.steps.indexOf("delete"));
  });

  it("is owner-only", async () => {
    requireOwnerContextMock.mockResolvedValue(NextResponse.json({ error: "Forbidden" }, { status: 403 }));

    const response = await disconnect("youtube");

    expect(response.status).toBe(403);
    expect(connectionDeleteManyMock).not.toHaveBeenCalled();
  });

  // YouTube API Services policy (2026-11-09): disconnecting YouTube deletes the
  // YouTube data the app keeps for the workspace, in the same transaction.
  it("disconnecting YouTube also deletes the workspace's YouTube statistics, in one transaction", async () => {
    const response = await disconnect("youtube");

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, deletedCount: 1 });
    expect(connectionDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "youtube" } });
    expect(metricDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "youtube" } });
    expect(transactionMock).toHaveBeenCalledTimes(1);
  });

  // F3 (R1 pages H1): disconnecting any platform deletes the numbers read from
  // it, not only YouTube's. A workspace has one connection per platform, so
  // its PostMetric rows for that platform are that connection's.
  it.each(["facebook_page", "instagram", "linkedin", "pinterest", "x", "tiktok"])(
    "disconnecting %s also deletes the workspace's numbers for that platform, in one transaction",
    async (platform) => {
      const response = await disconnect(platform);

      expect(response.status).toBe(200);
      expect(connectionDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform } });
      expect(metricDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform } });
      expect(listingMetricDeleteManyMock).not.toHaveBeenCalled();
      expect(transactionMock).toHaveBeenCalledTimes(1);
      expect(pendingDeleteManyMock).toHaveBeenCalledTimes(1);
    },
  );

  // The copies of the listing's daily numbers stored until 2026-12-28
  // (LocationMetricDaily) were only ever read through the workspace's one
  // Google Business Profile connection.
  it("disconnecting Google Business Profile also deletes the workspace's stored listing numbers", async () => {
    const response = await disconnect("google_business_profile");

    expect(response.status).toBe(200);
    expect(connectionDeleteManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "google_business_profile" },
    });
    expect(metricDeleteManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "google_business_profile" },
    });
    expect(listingMetricDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" } });
    expect(transactionMock).toHaveBeenCalledTimes(1);
    expect(pendingDeleteManyMock).toHaveBeenCalledTimes(1);
  });

  // F3 (R1 security H1): the active workspace is one cookie for every tab.
  it("409s a page rendered for another workspace, and deletes nothing", async () => {
    const response = await disconnect("instagram", { workspaceId: "ws-2" });

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    nothingDeleted();
  });

  it.each([
    ["no body", null],
    ["a body without the id", {}],
  ])("400s %s, and deletes nothing", async (_label, body) => {
    const response = await disconnect("instagram", body);

    expect(response.status).toBe(400);
    nothingDeleted();
  });

  it("400s an unknown platform", async () => {
    const response = await disconnect("myspace");

    expect(response.status).toBe(400);
    expect(connectionDeleteManyMock).not.toHaveBeenCalled();
  });
});

// R32 publishing L1: the connection-status read answers for the page's workspace only.
describe("GET /api/connections/[platform]", () => {
  function read(workspaceId: string | null) {
    const address = new URL("http://localhost/api/connections/x");
    if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
    return GET(new NextRequest(address), { params: Promise.resolve({ platform: "x" }) } as never);
  }

  beforeEach(() => {
    getWorkspaceContextMock.mockReset();
    getWorkspaceContextMock.mockResolvedValue(CONTEXT);
    connectionFindFirstMock.mockReset();
    connectionFindFirstMock.mockResolvedValue({ id: "conn-1" });
  });

  it("answers for the page's workspace", async () => {
    const response = await read("ws-1");
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ connected: true });
  });

  it("409s another workspace's id and reads nothing", async () => {
    const response = await read("ws-2");
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe("WORKSPACE_CHANGED");
    expect(connectionFindFirstMock).not.toHaveBeenCalled();
  });

  it("400s a read that sent no id", async () => {
    expect((await read(null)).status).toBe(400);
    expect(connectionFindFirstMock).not.toHaveBeenCalled();
  });
});

// R79-O: Disconnect and Switch account deleted whichever account was connected
// for the platform, so a Settings tab still showing account A removed account
// B that a client had connected since through /c. The page sends the id of
// the connection it shows; only that one is deleted.
describe("DELETE /api/connections/[platform]: only the connection the page shows", () => {
  const AGAIN =
    "Instagram was connected again since this page loaded, so nothing was disconnected. Check the account shown now, then disconnect it if you meant to.";

  it("still the connected account: it and its numbers are deleted, as before", async () => {
    const response = await disconnect("instagram", { workspaceId: "ws-1", connectionId: "conn-a" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, deletedCount: 1 });
    expect(connectionDeleteManyMock).toHaveBeenCalledWith({ where: { id: "conn-a", workspaceId: "ws-1", platform: "instagram" } });
    expect(metricDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "instagram" } });
    expect(pendingDeleteManyMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "instagram" } });
  });

  it("another account connected since: 409, and its numbers and waiting choices stay", async () => {
    connectionDeleteManyMock.mockReturnValue(Promise.resolve({ count: 0 }));
    connectionFindFirstMock.mockResolvedValue({ id: "conn-b" });
    const response = await disconnect("instagram", { workspaceId: "ws-1", connectionId: "conn-a" });
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: AGAIN, code: "CONNECTION_REPLACED" });
    expect(connectionDeleteManyMock).toHaveBeenCalledTimes(1);
    expect(metricDeleteManyMock).not.toHaveBeenCalled();
    expect(pendingDeleteManyMock).not.toHaveBeenCalled();
    expect(listingMetricDeleteManyMock).not.toHaveBeenCalled();
  });

  // R100-V: the account connected since is not this disconnect's, so its token is never revoked.
  it("another account connected since: nothing is revoked", async () => {
    connectionDeleteManyMock.mockReturnValue(Promise.resolve({ count: 0 }));
    connectionFindFirstMock.mockResolvedValue({ id: "conn-b" });
    rv.connectionsBeingRemoved.mockResolvedValue([]);
    const response = await disconnect("youtube", { workspaceId: "ws-1", connectionId: "conn-a" });
    expect(response.status).toBe(409);
    expect(rv.connectionsBeingRemoved).toHaveBeenCalledWith(TX, { id: "conn-a", workspaceId: "ws-1", platform: "youtube" });
    expect(rv.revokesAfterRemoval).not.toHaveBeenCalled();
    expect(rv.afterCallbacks).toHaveLength(0);
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
  });

  it("already disconnected and nothing connected since: ok", async () => {
    connectionDeleteManyMock.mockReturnValue(Promise.resolve({ count: 0 }));
    connectionFindFirstMock.mockResolvedValue(null);
    const response = await disconnect("instagram", { workspaceId: "ws-1", connectionId: "conn-a" });
    expect(response.status).toBe(200);
  });

  it("an id that is not a string is refused, and nothing is deleted", async () => {
    const response = await disconnect("instagram", { workspaceId: "ws-1", connectionId: 5 });
    expect(response.status).toBe(400);
    nothingDeleted();
  });
});

// R100-V (YouTube developer policy III.D.2.c): Disconnect and Switch account
// (which disconnects first) revoke the old token at the platform once the
// delete has committed, best effort.
describe("DELETE /api/connections/[platform]: revoking at the platform", () => {
  it.each([
    ["the page's connection", { workspaceId: "ws-1", connectionId: "conn-a" }, { id: "conn-a", workspaceId: "ws-1", platform: "youtube" }],
    ["whichever is connected (a page from before R79-O)", { workspaceId: "ws-1" }, { workspaceId: "ws-1", platform: "youtube" }],
  ])("%s: tokens read and the shared-grant check made in the delete's transaction, then one revoke after the commit", async (_label, body, where) => {
    const response = await disconnect("youtube", body);

    expect(response.status).toBe(200);
    expect(rv.connectionsBeingRemoved).toHaveBeenCalledWith(TX, where);
    expect(rv.revokesAfterRemoval).toHaveBeenCalledWith(TX, [REMOVED]);
    // The response is decided before the revoke runs.
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
    await runAfterCallbacks();
    expect(rv.revokeAtPlatform).toHaveBeenCalledTimes(1);
    expect(rv.revokeAtPlatform).toHaveBeenCalledWith([TARGET]);
    expect(rv.steps).toEqual([
      "read tokens in tx",
      "delete",
      "check shared grant in tx",
      "commit",
      "after registered",
      "revoke",
    ]);
  });

  it("a revoke that fails or times out leaves the disconnect done, with the same answer", async () => {
    const actual = await vi.importActual<typeof import("@/server/connections/revokeAtPlatform")>(
      "@/server/connections/revokeAtPlatform",
    );
    rv.revokeAtPlatform.mockImplementation(actual.revokeAtPlatform);
    const fetchMock = vi.fn(async () => {
      throw Object.assign(new Error("Request timed out after 5000ms"), { code: "FETCH_TIMEOUT" });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const response = await disconnect("youtube", { workspaceId: "ws-1", connectionId: "conn-a" });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true, deletedCount: 1 });
      await expect(runAfterCallbacks()).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Reviewer fix round 2: a stored token that cannot be opened never blocks a Disconnect.
  it("a token that cannot be opened: the disconnect is done, with no revoke for it", async () => {
    const actual = await vi.importActual<typeof import("@/server/connections/revokeAtPlatform")>(
      "@/server/connections/revokeAtPlatform",
    );
    rv.connectionsBeingRemoved.mockImplementation(actual.connectionsBeingRemoved);
    rv.revokesAfterRemoval.mockImplementation(actual.revokesAfterRemoval);
    TX.socialConnection.findMany.mockResolvedValue([
      { id: "conn-a", platform: "tiktok", userId: "user-1", workspaceId: "ws-1", accountIdentifier: "open-1", metadata: null },
    ]);
    TX.socialConnection.findUnique.mockRejectedValue(new Error("Sealed secret is truncated or corrupt"));
    connectionFindFirstMock.mockResolvedValue(null);

    const response = await disconnect("tiktok", { workspaceId: "ws-1", connectionId: "conn-a" });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, deletedCount: 1 });
    expect(connectionDeleteManyMock).toHaveBeenCalledWith({ where: { id: "conn-a", workspaceId: "ws-1", platform: "tiktok" } });
    await runAfterCallbacks();
    expect(rv.revokeAtPlatform).toHaveBeenCalledWith([]);
  });

  it("a delete that fails revokes nothing", async () => {
    connectionDeleteManyMock.mockRejectedValue(new Error("db down"));

    const response = await disconnect("youtube", { workspaceId: "ws-1", connectionId: "conn-a" });

    expect(response.status).toBe(500);
    expect(rv.afterCallbacks).toHaveLength(0);
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
  });
});
