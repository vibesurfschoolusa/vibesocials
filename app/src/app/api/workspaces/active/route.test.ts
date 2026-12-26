import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// workspaces/switch/route.test.ts). route.ts imports `@/lib/db` and
// `@/lib/workspace` (the shared `requireOwnerContext` owner gate — review
// fix round 1, Minor 1) at module scope, so both must be mocked before
// route.ts is imported below. The gate's own 401/403 mapping is unit-tested
// in src/lib/workspace.test.ts; here it's mocked to either the owner
// context or a ready-made error response.
//
// DELETE runs the real server/account/deleteWorkspace.ts against these
// mocks. `m.callLog` records the transaction's start and commit (or
// rollback) and every write, so the tests check that the queue rows and the
// row deletes share the transaction and that no file is deleted before the
// commit.
const m = vi.hoisted(() => ({
  update: vi.fn(),
  requireOwnerContext: vi.fn(),
  provisionPersonalWorkspace: vi.fn(),
  checkRateLimit: vi.fn(),
  cookieSet: vi.fn(),
  del: vi.fn(),
  memberCount: vi.fn(),
  memberFindMany: vi.fn(),
  postJobFindFirst: vi.fn(),
  mediaFindMany: vi.fn(),
  workspaceDeleteMany: vi.fn(),
  executeRaw: vi.fn(),
  queueCreate: vi.fn(),
  queueDeleteMany: vi.fn(),
  copyUsage: vi.fn(),
  connectionFindMany: vi.fn(),
  connectionFindUnique: vi.fn(),
  connectionFindFirst: vi.fn(),
  callLog: [] as string[],
}));
const updateMock = m.update;
const requireOwnerContextMock = m.requireOwnerContext;

vi.mock("@/lib/db", () => {
  // $transaction replays the callback against this same object (mirrors
  // workspaces/leave/route.test.ts), so tx.<model> resolves to these mocks.
  const prisma: Record<string, unknown> = {
    $executeRaw: m.executeRaw,
    workspace: { update: m.update, deleteMany: m.workspaceDeleteMany },
    // R109-C: deleteWorkspaceRows deletes the workspace's admin action records first.
    adminAction: { deleteMany: async () => ({ count: 0 }) },
    // The workspace's report logo, read under a row lock and queued with its files (none here).
    // And the caller, read again in the transaction (lib/currentAuthority.ts).
    $queryRaw: async (sql: readonly string[]) =>
      sql.join("").includes('"User"') ? [{ sessionVersion: 0, role: "owner" }] : [],
    workspaceMember: {
      count: m.memberCount,
      // Everyone here, asked about the undo window (../ownerUndoWindow.ts), apart from the other members.
      findMany: (args: { where: { userId?: unknown } }) =>
        args.where.userId === undefined ? [{ userId: "user-1" }, { userId: "user-2" }] : m.memberFindMany(args),
    },
    // V1 fix round 1: the posts' video covers, queued with the files (none here).
    postJob: { findFirst: m.postJobFindFirst, findMany: async () => [] },
    mediaItem: { findMany: m.mediaFindMany },
    pendingBlobDeletion: { createManyAndReturn: m.queueCreate, deleteMany: m.queueDeleteMany },
    // R100-V: read only when a test runs the real revoke rules.
    socialConnection: { findMany: m.connectionFindMany, findUnique: m.connectionFindUnique, findFirst: m.connectionFindFirst },
    $transaction: async (cb: (tx: unknown) => unknown) => {
      m.callLog.push("transaction");
      try {
        const result = await cb(prisma);
        m.callLog.push("commit");
        return result;
      } catch (error) {
        m.callLog.push("rollback");
        throw error;
      }
    },
  };
  return { prisma };
});

vi.mock("@/lib/workspace", () => ({
  ACTIVE_WORKSPACE_COOKIE: "vs_active_workspace",
  requireOwnerContext: m.requireOwnerContext,
  provisionPersonalWorkspace: m.provisionPersonalWorkspace,
}));

// The window query itself is tested in server/auth/undoWindow.test.ts.
const { undoWindowMock } = vi.hoisted(() => ({ undoWindowMock: vi.fn<(db: unknown, userId: string) => Promise<Date | null>>(async () => null) }));
vi.mock("@/server/auth/undoWindow", () => ({ accountUndoWindowUntil: undoWindowMock }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: m.cookieSet }) }));
vi.mock("@vercel/blob", () => ({ del: m.del }));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
// R5-security M1: the copy itself is tested in server/usage/usageLog.test.ts.
vi.mock("@/server/usage/usageLog", () => ({ copyUsageBeforeDeletion: m.copyUsage }));

// R100-V: the platform revoke's own rules are in server/connections/revokeAtPlatform.test.ts.
// Each mock notes the last step of the call log when it ran.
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
    rv.steps.push(`after registered, after ${m.callLog.at(-1)}`);
    rv.afterCallbacks.push(callback);
  },
}));

import { DELETE, PATCH } from "./route";

const OWNER_CONTEXT = {
  user: { id: "user-1", email: "owner@example.com", name: "Owner", sessionVersion: 0 },
  workspace: { id: "ws-1", name: "Old name", companyWebsite: null, defaultHashtags: null },
  role: "owner" as const,
  memberCount: 1,
};

/** The Team card sends the workspace its page was rendered for (F3). */
function jsonRequest(body: Record<string, unknown>): Request {
  return new Request("http://localhost/api/workspaces/active", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ workspaceId: "ws-1", ...body }),
  });
}

beforeEach(() => {
  updateMock.mockReset();
  requireOwnerContextMock.mockReset();
  requireOwnerContextMock.mockResolvedValue(OWNER_CONTEXT);
});

describe("PATCH /api/workspaces/active", () => {
  it("returns the gate's 401 response as-is when unauthenticated", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );

    const response = await PATCH(jsonRequest({ name: "New name" }));

    expect(response.status).toBe(401);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns the gate's 403 response as-is when a member (not owner) calls it", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Your role or workspace changed. Reload the page." }, { status: 403 }),
    );

    const response = await PATCH(jsonRequest({ name: "New name" }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Your role or workspace changed. Reload the page.",
    });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid JSON", async () => {
    const badRequest = new Request("http://localhost/api/workspaces/active", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "{not valid json",
    });

    const response = await PATCH(badRequest);

    expect(response.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns 400 when name is missing or not a string", async () => {
    const response = await PATCH(jsonRequest({}));

    expect(response.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the trimmed name is empty", async () => {
    const response = await PATCH(jsonRequest({ name: "   " }));

    expect(response.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("returns 400 when the trimmed name exceeds 60 characters", async () => {
    const response = await PATCH(jsonRequest({ name: "a".repeat(61) }));

    expect(response.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("accepts a name at exactly 60 characters", async () => {
    const name = "a".repeat(60);
    updateMock.mockResolvedValue({ id: "ws-1", name });

    const response = await PATCH(jsonRequest({ name }));

    expect(response.status).toBe(200);
  });

  it("accepts a name at exactly 1 character", async () => {
    updateMock.mockResolvedValue({ id: "ws-1", name: "x" });

    const response = await PATCH(jsonRequest({ name: "x" }));

    expect(response.status).toBe(200);
  });

  it("trims the name before validating and persisting, and updates the ACTIVE workspace", async () => {
    updateMock.mockResolvedValue({ id: "ws-1", name: "Trimmed name" });

    const response = await PATCH(jsonRequest({ name: "  Trimmed name  " }));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toEqual({ id: "ws-1", name: "Trimmed name" });
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { name: "Trimmed name" },
      select: { id: true, name: true },
    });
  });
});

// R23 new-customer L2: a name with a double space showed collapsed in the
// delete dialog (HTML), so typing what it showed was refused.
describe("PATCH /api/workspaces/active: spaces", () => {
  it("collapses runs of spaces, as creating a workspace does", async () => {
    updateMock.mockResolvedValue({ id: "ws-1", name: "Surf Co" });

    const response = await PATCH(jsonRequest({ name: " Surf  \t Co " }));

    expect(response.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { name: "Surf Co" },
      select: { id: true, name: true },
    });
  });
});

// F3 (R1 security H1): a rename typed in a tab left on workspace A must not
// rename workspace B.
describe("PATCH /api/workspaces/active and the rendered workspace", () => {
  it("409s another workspace's id, and renames nothing", async () => {
    const response = await PATCH(jsonRequest({ name: "New name", workspaceId: "ws-2" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it("400s a rename without the id, and renames nothing", async () => {
    const response = await PATCH(
      new Request("http://localhost/api/workspaces/active", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "New name" }),
      }),
    );

    expect(response.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/workspaces/active", () => {
  const FILE = (name: string) => `https://abc123.public.blob.vercel-storage.com/${name}.png`;

  type MediaRow = { id: string; workspaceId: string; storageLocation: string };
  type MediaWhere = {
    workspaceId: { in?: string[]; notIn?: string[] };
    id?: { gt: string };
    storageLocation?: { in: string[] };
  };
  let media: MediaRow[];
  let otherMembers: { user: { id: string; name: string | null; email: string } }[];
  let remainingMemberships: Record<string, number>;

  function deleteRequest(body: Record<string, unknown>): Request {
    return new Request("http://localhost/api/workspaces/active", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-1", ...body }),
    });
  }

  /** Counts for workspaceDeletionRefusal, then the rehome counts. */
  function refusalCounts({ otherOwners = 0, callerMemberships = 2 } = {}) {
    m.memberCount.mockImplementation(
      async ({ where }: { where: { role?: string; userId: unknown } }) => {
        if (where.role === "owner") {
          m.callLog.push("check owners");
          return otherOwners;
        }
        if (where.userId === "user-1") {
          m.callLog.push("check memberships");
          return callerMemberships;
        }
        return remainingMemberships[where.userId as string] ?? 0;
      },
    );
  }

  function nothingWritten() {
    for (const mock of [m.queueCreate, m.workspaceDeleteMany, m.provisionPersonalWorkspace, m.del, m.cookieSet]) {
      expect(mock).not.toHaveBeenCalled();
    }
  }

  beforeEach(() => {
    m.callLog.length = 0;
    media = [];
    otherMembers = [];
    remainingMemberships = {};
    vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
    vi.stubEnv("BLOB_STORE_ID", "");
    for (const mock of [
      m.provisionPersonalWorkspace,
      m.checkRateLimit,
      m.cookieSet,
      m.del,
      m.memberCount,
      m.memberFindMany,
      m.postJobFindFirst,
      m.mediaFindMany,
      m.workspaceDeleteMany,
      m.executeRaw,
      m.queueCreate,
      m.queueDeleteMany,
      m.copyUsage,
    ]) {
      mock.mockReset();
    }
    m.copyUsage.mockImplementation(async (_tx: unknown, input: { workspaceIds: string[]; userId: string }) => {
      m.callLog.push(`copy usage ${input.workspaceIds.join(",")} for ${input.userId}`);
    });
    m.checkRateLimit.mockResolvedValue({ allowed: true });
    refusalCounts();
    m.postJobFindFirst.mockResolvedValue(null);
    m.executeRaw.mockImplementation(async (_strings: unknown, key: string) => {
      m.callLog.push(`lock ${key}`);
      return 0;
    });
    m.del.mockImplementation(async (keys: string[]) => {
      m.callLog.push(`del ${keys.join(",")}`);
    });
    m.queueCreate.mockImplementation(async ({ data }: { data: { url: string }[] }) => {
      m.callLog.push(`queue ${data.map((row) => row.url).join(",")}`);
      return data.map((row, index) => ({ id: `q${index}`, url: row.url }));
    });
    m.queueDeleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => {
      m.callLog.push(`unqueue ${where.id.in.join(",")}`);
      return { count: where.id.in.length };
    });
    m.workspaceDeleteMany.mockImplementation(async () => {
      m.callLog.push("delete-workspace");
      return { count: 1 };
    });
    m.memberFindMany.mockImplementation(async () => otherMembers);
    m.mediaFindMany.mockImplementation(async ({ where }: { where: MediaWhere }) =>
      media.filter((row) => {
        if (where.workspaceId.in && !where.workspaceId.in.includes(row.workspaceId)) return false;
        if (where.workspaceId.notIn && where.workspaceId.notIn.includes(row.workspaceId)) return false;
        if (where.id && !(row.id > where.id.gt)) return false;
        if (where.storageLocation && !where.storageLocation.in.includes(row.storageLocation)) {
          return false;
        }
        return true;
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const REMOVED = [{ id: "conn-yt", platform: "youtube", workspaceId: "ws-1" }];
  const TARGETS = [{ connectionId: "conn-yt", workspaceId: "ws-1", platform: "youtube", token: "old-refresh" }];
  beforeEach(() => {
    rv.steps = [];
    rv.afterCallbacks = [];
    rv.connectionsBeingRemoved.mockReset().mockImplementation(async () => {
      rv.steps.push(`read tokens, after ${m.callLog.at(-1)}`);
      return REMOVED;
    });
    rv.revokesAfterRemoval.mockReset().mockImplementation(async () => {
      rv.steps.push(`check shared grant, after ${m.callLog.at(-1)}`);
      return TARGETS;
    });
    rv.revokeAtPlatform.mockReset().mockResolvedValue(undefined);
  });

  // R100-V: deleting a workspace removes its connections, so their tokens are revoked at the platform.
  it("reads the workspace's connections before the rows go and checks for a shared grant after, in the transaction; revokes after the commit", async () => {
    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    const tx = rv.connectionsBeingRemoved.mock.calls[0]?.[0];
    expect(rv.connectionsBeingRemoved).toHaveBeenCalledWith(tx, { workspaceId: { in: ["ws-1"] } });
    expect(rv.revokesAfterRemoval).toHaveBeenCalledWith(tx, REMOVED);
    expect(rv.steps).toEqual([
      "read tokens, after copy usage ws-1 for user-1",
      "check shared grant, after delete-workspace",
      expect.stringMatching(/^after registered, after (commit|del |unqueue )/),
    ]);
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
    for (const callback of rv.afterCallbacks) await callback();
    expect(rv.revokeAtPlatform).toHaveBeenCalledTimes(1);
    expect(rv.revokeAtPlatform).toHaveBeenCalledWith(TARGETS);
  });

  it("a token that cannot be opened: the workspace is still deleted, with no revoke for it", async () => {
    const actual = await vi.importActual<typeof import("@/server/connections/revokeAtPlatform")>(
      "@/server/connections/revokeAtPlatform",
    );
    rv.connectionsBeingRemoved.mockImplementation(actual.connectionsBeingRemoved);
    rv.revokesAfterRemoval.mockImplementation(actual.revokesAfterRemoval);
    m.connectionFindMany.mockResolvedValue([
      { id: "conn-tt", platform: "tiktok", userId: "user-1", workspaceId: "ws-1", accountIdentifier: "open-1", metadata: null },
    ]);
    m.connectionFindUnique.mockRejectedValue(new Error("Sealed secret is truncated or corrupt"));
    m.connectionFindFirst.mockResolvedValue(null);

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    expect(m.callLog).toContain("delete-workspace");
    expect(m.callLog).toContain("commit");
    for (const callback of rv.afterCallbacks) await callback();
    expect(rv.revokeAtPlatform).toHaveBeenCalledWith([]);
  });

  // Red team follow-up 2026-12-24: as deleting the account, so a hijacker who
  // changed the email can't erase the work before the owner undoes it.
  it("refuses while the caller's email change can still be undone, and changes nothing", async () => {
    const until = new Date("2026-12-27T12:00:00.000Z");
    undoWindowMock.mockResolvedValueOnce(until);

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "You changed your email recently. You can delete this workspace after December 27, 2026, or undo the change from the link sent to your previous address.",
      undoLock: "delete_own",
      until: until.toISOString(),
    });
    expect(m.callLog).toEqual([]);
    nothingWritten();
  });

  // Red team follow-up 2026-12-24: a second account made an owner, which then
  // makes the first a member, must not get round it.
  it("refuses while any other member's email change can be undone, before anything else", async () => {
    const until = new Date("2026-12-27T12:00:00.000Z");
    undoWindowMock.mockImplementation(async (_db, userId) => (userId === "user-2" ? until : null));
    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));
    undoWindowMock.mockImplementation(async () => null);

    expect(response.status).toBe(409);
    expect((await response.json()).error).toBe(
      "Someone in this workspace changed their email address recently, so it can't be deleted until after December 27, 2026.",
    );
    expect(m.callLog).toEqual([]);
    nothingWritten();
  });

  it("a refused deletion revokes nothing", async () => {
    refusalCounts({ otherOwners: 1 });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    expect(rv.afterCallbacks).toHaveLength(0);
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
  });

  it("returns the gate's 403 as-is when a member calls it, and changes nothing", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Your role or workspace changed. Reload the page." }, { status: 403 }),
    );

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(403);
    // R66 pages-a-2 L1: the gate's reload sentence, as Team's Delete shows it.
    await expect(response.json()).resolves.toEqual({ error: "Your role or workspace changed. Reload the page." });
    nothingWritten();
  });

  it("returns the gate's 401 when signed out", async () => {
    requireOwnerContextMock.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(401);
  });

  it("returns 429 when rate limited", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 30 });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(429);
    nothingWritten();
  });

  it("returns 400 on invalid JSON", async () => {
    const response = await DELETE(
      new Request("http://localhost/api/workspaces/active", { method: "DELETE", body: "{nope" }),
    );

    expect(response.status).toBe(400);
  });

  it("returns 400 when confirmName does not match", async () => {
    for (const confirmName of ["old name", "Old nam", "Oldname", "", undefined]) {
      const response = await DELETE(deleteRequest({ confirmName }));
      expect(response.status).toBe(400);
    }
    nothingWritten();
  });

  // R23 new-customer L2: a name stored with a double space before renames
  // collapsed them shows collapsed in the dialog, so that is what gets typed.
  it("deletes a name stored with a double space when the name is typed as the dialog shows it", async () => {
    requireOwnerContextMock.mockResolvedValue({ ...OWNER_CONTEXT, workspace: { ...OWNER_CONTEXT.workspace, name: "Surf  Co" } });

    const response = await DELETE(deleteRequest({ confirmName: "Surf Co" }));

    expect(response.status).toBe(200);
    expect(m.workspaceDeleteMany).toHaveBeenCalled();
  });

  // R111 "names" L: the dialog's rule (lib/workspaceNameMatch.ts): an iPhone's
  // curly apostrophe either way, a keyboard suggestion's trailing space, NFD.
  it("deletes when the name is typed with a curly apostrophe, a trailing space or decomposed letters", async () => {
    const cases = [
      { stored: "Joe's Surf Shop", typed: "Joe\u2019s Surf Shop" },
      { stored: "Joe\u2019s Surf Shop", typed: "Joe's Surf Shop" },
      { stored: "Old name", typed: "Old name " },
      { stored: "Caf\u00e9 Surf", typed: "Cafe\u0301 Surf" },
    ];
    for (const { stored, typed } of cases) {
      requireOwnerContextMock.mockResolvedValue({ ...OWNER_CONTEXT, workspace: { ...OWNER_CONTEXT.workspace, name: stored } });
      const response = await DELETE(deleteRequest({ confirmName: typed }));
      expect(response.status, `${stored} / ${typed}`).toBe(200);
    }
  });

  it("still refuses a wrong name for a name stored with a double space", async () => {
    requireOwnerContextMock.mockResolvedValue({ ...OWNER_CONTEXT, workspace: { ...OWNER_CONTEXT.workspace, name: "Surf  Co" } });
    for (const confirmName of ["Surf", "surf co", "Surf Cot", "SurfCo"]) {
      const response = await DELETE(deleteRequest({ confirmName }));
      expect(response.status).toBe(400);
    }
    nothingWritten();
  });

  it("refuses with 409 when another owner exists, writing nothing and deleting no file", async () => {
    media = [{ id: "m1", workspaceId: "ws-1", storageLocation: FILE("a") }];
    refusalCounts({ otherOwners: 1 });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "This workspace has another owner. Only a workspace with one owner can be deleted.",
    });
    expect(m.callLog.at(-1)).toBe("rollback");
    nothingWritten();
  });

  it("checks for a second owner under the ws-owners lock, inside the transaction", async () => {
    // A co-owner promoted after the Settings page loaded, before this request.
    refusalCounts({ otherOwners: 1 });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    expect(m.callLog).toEqual(["transaction", "lock ws-owners:ws-1", "check owners", "rollback"]);
  });

  it("refuses with 409 while a post is publishing, writing nothing", async () => {
    m.postJobFindFirst.mockResolvedValue({ id: "job-1" });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "A post is still being sent. If a platform asked us to wait, this can take up to a day. You can delete once it has finished. Activity, in the workspace the post belongs to, shows how it is going.",
    });
    nothingWritten();
  });

  it("refuses with 409 when it is the caller's last workspace, writing nothing", async () => {
    refusalCounts({ callerMemberships: 1 });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "This is your only workspace. To leave Vibe Socials, delete your account instead.",
    });
    nothingWritten();
  });

  it("queues the files and deletes the rows in one transaction, then deletes the files after the commit", async () => {
    media = [
      { id: "m1", workspaceId: "ws-1", storageLocation: FILE("a") },
      { id: "m2", workspaceId: "ws-1", storageLocation: FILE("b") },
    ];

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: true });
    expect(m.callLog).toEqual([
      "transaction",
      "lock ws-owners:ws-1",
      "check owners",
      "check memberships",
      `lock ${FILE("a")}`,
      `lock ${FILE("b")}`,
      `queue ${FILE("a")},${FILE("b")}`,
      // R5-security M1: in the same transaction, before the rows go.
      "copy usage ws-1 for user-1",
      "delete-workspace",
      "commit",
      `del ${FILE("a")},${FILE("b")}`,
      "unqueue q0,q1",
    ]);
    expect(m.workspaceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ws-1"] } } });
    expect(m.cookieSet).toHaveBeenCalledWith(
      "vs_active_workspace",
      "",
      expect.objectContaining({ maxAge: 0, path: "/" }),
    );
  });

  it("does not queue a file another workspace still uses", async () => {
    media = [
      { id: "m1", workspaceId: "ws-1", storageLocation: FILE("shared") },
      { id: "m2", workspaceId: "ws-1", storageLocation: FILE("mine") },
      { id: "m3", workspaceId: "ws-other", storageLocation: FILE("shared") },
    ];

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    expect(m.queueCreate).toHaveBeenCalledWith({
      data: [{ url: FILE("mine") }],
      select: { id: true, url: true },
    });
    expect(m.del).toHaveBeenCalledWith([FILE("mine")], expect.anything());
  });

  it("still succeeds when the files fail to delete after the commit, and leaves them queued", async () => {
    media = [{ id: "m1", workspaceId: "ws-1", storageLocation: FILE("a") }];
    m.del.mockRejectedValue(new Error("blob down"));

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: true });
    expect(m.workspaceDeleteMany).toHaveBeenCalled();
    expect(m.queueDeleteMany).not.toHaveBeenCalled();
    expect(m.cookieSet).toHaveBeenCalled();
  });

  it("answers 500 and deletes no file when the transaction fails", async () => {
    media = [{ id: "m1", workspaceId: "ws-1", storageLocation: FILE("a") }];
    m.workspaceDeleteMany.mockRejectedValue(new Error("connection lost"));

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Could not delete this workspace. Nothing was changed. Try again.",
    });
    expect(m.callLog.at(-1)).toBe("rollback");
    expect(m.del).not.toHaveBeenCalled();
    expect(m.cookieSet).not.toHaveBeenCalled();
  });

  it("gives a member left with no workspace a new personal one, in the same transaction", async () => {
    otherMembers = [
      { user: { id: "user-2", name: "Lonely", email: "lonely@example.com" } },
      { user: { id: "user-3", name: "Busy", email: "busy@example.com" } },
    ];
    remainingMemberships = { "user-2": 0, "user-3": 1 };
    m.provisionPersonalWorkspace.mockImplementation(async () => {
      m.callLog.push("provision");
      return { workspaceId: "ws-new" };
    });

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    expect(m.memberFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: { not: "user-1" } },
      select: { user: { select: { id: true, name: true, email: true } } },
    });
    expect(m.provisionPersonalWorkspace).toHaveBeenCalledTimes(1);
    expect(m.provisionPersonalWorkspace).toHaveBeenCalledWith(expect.anything(), {
      id: "user-2",
      name: "Lonely",
      email: "lonely@example.com",
    });
    expect(m.callLog.indexOf("delete-workspace")).toBeLessThan(m.callLog.indexOf("provision"));
    expect(m.callLog.indexOf("provision")).toBeLessThan(m.callLog.indexOf("commit"));
  });

  it("takes the ws-provision locks in user-id order, whatever order the members come back in", async () => {
    otherMembers = [
      { user: { id: "user-9", name: null, email: "nine@example.com" } },
      { user: { id: "user-2", name: null, email: "two@example.com" } },
      { user: { id: "user-5", name: null, email: "five@example.com" } },
    ];
    remainingMemberships = { "user-9": 1, "user-2": 1, "user-5": 1 };

    const response = await DELETE(deleteRequest({ confirmName: "Old name" }));

    expect(response.status).toBe(200);
    expect(m.callLog.filter((entry) => entry.startsWith("lock ws-provision:"))).toEqual([
      "lock ws-provision:user-2",
      "lock ws-provision:user-5",
      "lock ws-provision:user-9",
    ]);
  });

  // F3 (R1 client journey L9): the typed name alone is not enough, since two
  // workspaces can share a name; the id the page was rendered for must match.
  it("409s the right name with another workspace's id, and deletes nothing", async () => {
    const response = await DELETE(deleteRequest({ confirmName: "Old name", workspaceId: "ws-victim" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ code: "WORKSPACE_CHANGED" });
    nothingWritten();
  });

  it("400s the right name without an id, and deletes nothing", async () => {
    const response = await DELETE(
      new Request("http://localhost/api/workspaces/active", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmName: "Old name" }),
      }),
    );

    expect(response.status).toBe(400);
    nothingWritten();
  });

  it("acts only on the caller's active owned workspace, whatever else the body says", async () => {
    media = [
      { id: "m1", workspaceId: "ws-1", storageLocation: FILE("mine") },
      { id: "m2", workspaceId: "ws-victim", storageLocation: FILE("theirs") },
    ];

    const response = await DELETE(deleteRequest({ confirmName: "Old name", id: "ws-victim" }));

    expect(response.status).toBe(200);
    expect(m.workspaceDeleteMany).toHaveBeenCalledTimes(1);
    expect(m.workspaceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ws-1"] } } });
    expect(m.del).toHaveBeenCalledWith([FILE("mine")], expect.anything());
    expect(m.postJobFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: { in: ["ws-1"] } }),
      }),
    );
  });
});
