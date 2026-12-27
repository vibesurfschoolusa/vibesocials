import bcrypt from "bcryptjs";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The route runs the real deletion plan, loader and file cleanup
// (server/account/*) against this mocked prisma, so the tests check what is
// changed and in what order, not just which helper was called.
const m = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    callLog: [] as string[],
    getCurrentUser: fn(),
    checkRateLimit: fn(),
    deliverAccountEmail: fn(),
    del: fn(),
    memberFindMany: fn(),
    memberCount: fn(),
    executeRaw: fn(),
    workspaceFindMany: fn(),
    connectionFindMany: fn(),
    connectionFindUnique: fn(),
    connectionFindFirst: fn(),
    mediaFindMany: fn(),
    postJobFindMany: fn(),
    metricFindMany: fn(),
    postJobFindFirst: fn(),
    connectionUpdateMany: fn(),
    mediaUpdateMany: fn(),
    postJobUpdateMany: fn(),
    metricUpdateMany: fn(),
    workspaceDeleteMany: fn(),
    pendingDeleteMany: fn(),
    handshakeDeleteMany: fn(),
    inviteUpdateMany: fn(),
    userDelete: fn(),
    queueCreate: fn(),
    queueDeleteMany: fn(),
    copyUsage: fn(),
    leaveOut: fn(),
    payerRefusal: fn(),
    notice: fn(),
    undoWindowUntil: fn(),
  };
});

/** True while the route's transaction callback runs (set by the $transaction mock). */
const inTransaction = vi.hoisted(() => ({ value: false }));
/** The User row as read again (lib/currentAuthority.ts). */
const session = vi.hoisted(() => ({ version: 0 }));

vi.mock("@/lib/auth", () => ({ getCurrentUser: m.getCurrentUser }));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: m.checkRateLimit }));
vi.mock("@vercel/blob", () => ({ del: m.del }));
// deliverAccountEmail never throws (it logs and returns false), so the mock
// resolves false the way a failed or unconfigured send really behaves.
vi.mock("@/lib/accountEmails", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/accountEmails")>()),
  deliverAccountEmail: m.deliverAccountEmail,
}));
vi.mock("@/lib/db", () => {
  // R118-S 1: the loader reads the user's own rows as GROUP BY "workspaceId";
  // here that is each table's findMany mock asked for distinct workspace ids.
  const groupBy =
    (findMany: (args: unknown) => Promise<{ workspaceId: string }[]>) =>
    async ({ where }: { where: Record<string, unknown> }) =>
      [...new Set((await findMany({ where, select: { workspaceId: true }, distinct: ["workspaceId"] })).map((row) => row.workspaceId))].map(
        (workspaceId) => ({ workspaceId }),
      );
  const prisma: Record<string, unknown> = {
    $executeRaw: m.executeRaw,
    // The deleted workspaces' report logos, read under a row lock (none here).
    $queryRaw: async (sql: readonly string[]) => (sql.join("").includes('"User"') ? [{ sessionVersion: session.version }] : []),
    workspaceMember: { findMany: m.memberFindMany, count: m.memberCount },
    workspace: { findMany: m.workspaceFindMany, deleteMany: m.workspaceDeleteMany },
    // R109-C: deleteWorkspaceRows deletes the workspaces' admin action records first.
    adminAction: { deleteMany: async () => ({ count: 0 }) },
    socialConnection: {
      findMany: m.connectionFindMany,
      findUnique: m.connectionFindUnique,
      findFirst: m.connectionFindFirst,
      updateMany: m.connectionUpdateMany,
      groupBy: groupBy(m.connectionFindMany),
    },
    mediaItem: { findMany: m.mediaFindMany, updateMany: m.mediaUpdateMany, groupBy: groupBy(m.mediaFindMany) },
    postJob: {
      findMany: m.postJobFindMany,
      findFirst: m.postJobFindFirst,
      updateMany: m.postJobUpdateMany,
      groupBy: groupBy(m.postJobFindMany),
    },
    postMetric: { findMany: m.metricFindMany, updateMany: m.metricUpdateMany, groupBy: groupBy(m.metricFindMany) },
    pendingConnection: { deleteMany: m.pendingDeleteMany },
    oAuthHandshake: { deleteMany: m.handshakeDeleteMany },
    workspaceInvite: { updateMany: m.inviteUpdateMany },
    user: { delete: m.userDelete },
    pendingBlobDeletion: { createManyAndReturn: m.queueCreate, deleteMany: m.queueDeleteMany },
    $transaction: async (cb: (tx: unknown) => unknown) => {
      m.callLog.push("transaction");
      inTransaction.value = true;
      try {
        const result = await cb(prisma);
        m.callLog.push("commit");
        return result;
      } catch (error) {
        m.callLog.push("rollback");
        throw error;
      } finally {
        inTransaction.value = false;
      }
    },
  };
  return { prisma };
});

// R5-security M1: the copy itself is tested in server/usage/usageLog.test.ts.
vi.mock("@/server/usage/usageLog", () => ({ copyUsageBeforeDeletion: m.copyUsage }));
// Its rule has its own suite (server/autoFill/pool.test.ts).
vi.mock("@/server/autoFill/pool", () => ({ leaveOutUnapprovedFiles: m.leaveOut }));
// R5-security L2: the Stripe side is tested in server/billing/payerRefusal.test.ts.
vi.mock("@/server/billing/payerRefusal", () => ({ payerRefusal: m.payerRefusal }));
// R5-security L1 (review): the email itself is tested in formerOwnerNotice.test.ts.
vi.mock("@/app/api/workspaces/members/formerOwnerNotice", () => ({ noticeOwnersOfFormerOwner: m.notice }));
// R118-P item 5: the email itself is tested in server/notifications/leaverConnectionsEmail.test.ts.
const leaver = vi.hoisted(() => ({ notice: vi.fn() }));
vi.mock("@/server/notifications/leaverConnectionsEmail", () => ({ noticeOwnersOfLeaverConnections: leaver.notice }));
// The window query itself is tested in server/auth/undoWindow.test.ts.
vi.mock("@/server/auth/undoWindow", () => ({ accountUndoWindowUntil: m.undoWindowUntil }));

// R100-V: the platform revoke's own rules are in server/connections/revokeAtPlatform.test.ts.
// Each mock notes the last step of the call log when it ran (and adds none, so the logs above stay).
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

const { noticeCapMock } = vi.hoisted(() => ({ noticeCapMock: vi.fn(async () => true) }));
vi.mock("@/server/notifications/dailyNoticeCap", () => ({ dailyNoticeAllowed: noticeCapMock }));

import { DELETE } from "./route";
import { matchesConnectionWhere, type ConnectionRow } from "@/server/connections/connectionWhere.testkit";

const USER_ID = "user-1";
const FILE = (name: string) => `https://abc123.public.blob.vercel-storage.com/${name}.png`;
let passwordHash: string;

type Member = { userId: string; role: "owner" | "member"; createdAt: Date };
type Membership = { role: "owner" | "member"; workspace: { id: string; name: string; members: Member[] } };
let memberships: Membership[];
let media: { id: string; workspaceId: string; storageLocation: string }[];
/** The user's memberships as read inside the transaction; null = same as `memberships`. */
let freshMemberships: Membership[] | null;

const REMOVED = [{ id: "conn-yt", platform: "youtube", workspaceId: "ws-personal" }];
const TARGETS = [{ connectionId: "conn-yt", workspaceId: "ws-personal", platform: "youtube", token: "old-refresh" }];

const day = (n: number) => new Date(`2026-01-0${n}T00:00:00Z`);

function request(body: unknown): Request {
  return new Request("http://localhost/api/auth/account", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function logged(name: string, result: unknown = { count: 1 }) {
  return async (args: unknown) => {
    m.callLog.push(`${name} ${JSON.stringify(args)}`);
    return result;
  };
}

beforeAll(async () => {
  passwordHash = await bcrypt.hash("right-password", 4);
});

beforeEach(() => {
  session.version = 0;
  m.callLog.length = 0;
  for (const value of Object.values(m)) {
    if (typeof value === "function" && "mockReset" in value) value.mockReset();
  }
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
  vi.stubEnv("BLOB_STORE_ID", "");
  m.payerRefusal.mockResolvedValue(null);
  m.undoWindowUntil.mockResolvedValue(null);
  m.notice.mockResolvedValue({ clientLinksToReplace: true });
  m.leaveOut.mockImplementation(async (_tx: unknown, input: { workspaceId: string; userId: string }) => {
    m.callLog.push(`leave out files ${input.workspaceId} ${input.userId}`);
  });
  m.copyUsage.mockImplementation(async (_tx: unknown, input: { workspaceIds: string[]; userId: string }) => {
    m.callLog.push(`copy usage ${JSON.stringify({ workspaceIds: input.workspaceIds, userId: input.userId })}`);
  });
  memberships = [{ role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } }];
  media = [];
  freshMemberships = null;

  rv.steps = [];
  rv.afterCallbacks = [];
  rv.connectionsBeingRemoved.mockReset().mockImplementation(async () => {
    rv.steps.push(`read tokens at ${m.callLog.length}`);
    return REMOVED;
  });
  rv.revokesAfterRemoval.mockReset().mockImplementation(async () => {
    rv.steps.push(`check shared grant at ${m.callLog.length}`);
    return TARGETS;
  });
  rv.revokeAtPlatform.mockReset().mockResolvedValue(undefined);

  m.getCurrentUser.mockResolvedValue({ id: USER_ID, email: "me@example.com", sessionVersion: 0, passwordHash });
  m.checkRateLimit.mockResolvedValue({ allowed: true });
  m.deliverAccountEmail.mockResolvedValue(false);
  // The loader reads the user's memberships once before the transaction and
  // again inside it; `freshMemberships` is what changed in between.
  m.memberFindMany.mockImplementation(async ({ where }: { where: { userId?: unknown } }) => {
    if (where.userId !== USER_ID) throw new Error("unexpected workspaceMember.findMany");
    return inTransaction.value && freshMemberships ? freshMemberships : memberships;
  });
  m.memberCount.mockResolvedValue(0);
  m.executeRaw.mockImplementation(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    // R88-N item 2: the post handover is a raw UPDATE (so updatedAt stays);
    // logged with its SQL and values. Every other raw call takes a lock.
    if (strings.join("?").includes('UPDATE "PostJob"')) {
      m.callLog.push(`reassign postJob raw ${JSON.stringify({ sql: strings.join("?"), values })}`);
      return 1;
    }
    m.callLog.push(`lock ${values[0]}`);
    return 0;
  });
  m.workspaceFindMany.mockResolvedValue([]);
  m.connectionFindMany.mockResolvedValue([]);
  m.postJobFindMany.mockResolvedValue([]);
  m.metricFindMany.mockResolvedValue([]);
  m.postJobFindFirst.mockResolvedValue(null);
  m.mediaFindMany.mockImplementation(
    async ({ where }: { where: { userId?: string; workspaceId?: { in?: string[]; notIn?: string[] }; id?: { gt: string }; storageLocation?: { in: string[] } } }) => {
      if (where.userId) return []; // the "rows this user owns" lookup
      return media.filter((row) => {
        if (where.workspaceId?.in && !where.workspaceId.in.includes(row.workspaceId)) return false;
        if (where.workspaceId?.notIn && where.workspaceId.notIn.includes(row.workspaceId)) return false;
        if (where.id && !(row.id > where.id.gt)) return false;
        if (where.storageLocation && !where.storageLocation.in.includes(row.storageLocation)) return false;
        return true;
      });
    },
  );
  m.del.mockImplementation(logged("del", undefined));
  m.connectionUpdateMany.mockImplementation(logged("reassign socialConnection"));
  m.mediaUpdateMany.mockImplementation(logged("reassign mediaItem"));
  m.postJobUpdateMany.mockImplementation(logged("reassign postJob"));
  m.metricUpdateMany.mockImplementation(logged("reassign postMetric"));
  m.workspaceDeleteMany.mockImplementation(logged("delete workspaces"));
  m.pendingDeleteMany.mockImplementation(logged("delete pendingConnection"));
  m.handshakeDeleteMany.mockImplementation(logged("delete oAuthHandshake"));
  // The revoke stamps the current time, so the log keeps its filter and whether it stamps one.
  m.inviteUpdateMany.mockImplementation(async (args: { where: unknown; data: { revokedAt: unknown } }) => {
    m.callLog.push(`revoke workspaceInvite ${JSON.stringify(args.where)} ${args.data.revokedAt instanceof Date}`);
    return { count: 1 };
  });
  m.userDelete.mockImplementation(logged("delete user", {}));
  m.queueCreate.mockImplementation(async ({ data }: { data: { url: string }[] }) => {
    m.callLog.push(`queue ${data.map((row) => row.url).join(",")}`);
    return data.map((row, index) => ({ id: `q${index}`, url: row.url }));
  });
  m.queueDeleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => {
    m.callLog.push(`unqueue ${where.id.in.join(",")}`);
    return { count: where.id.in.length };
  });
});

/** R88-N item 2: the handover sets the owner column and nothing else, so updatedAt keeps its time. */
const HANDOVER_SQL = 'UPDATE "PostJob" SET "userId" = ? WHERE "workspaceId" = ? AND "userId" = ?';

function nothingChanged() {
  expect(m.callLog.some((line) => line.startsWith("reassign postJob"))).toBe(false);
  for (const mock of [
    m.del,
    m.queueCreate,
    m.connectionUpdateMany,
    m.mediaUpdateMany,
    m.postJobUpdateMany,
    m.metricUpdateMany,
    m.workspaceDeleteMany,
    m.inviteUpdateMany,
    m.userDelete,
  ]) {
    expect(mock).not.toHaveBeenCalled();
  }
}

describe("DELETE /api/auth/account", () => {
  it("returns 401 when signed out", async () => {
    m.getCurrentUser.mockResolvedValue(null);

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(401);
    nothingChanged();
  });

  it("rate limits 5 attempts per hour per user", async () => {
    m.checkRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 600 });

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(429);
    expect(m.checkRateLimit).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, limit: 5, windowMs: 60 * 60 * 1000 }),
    );
    nothingChanged();
  });

  it("returns 400 on invalid JSON", async () => {
    const response = await DELETE(
      new Request("http://localhost/api/auth/account", { method: "DELETE", body: "[" }),
    );

    expect(response.status).toBe(400);
  });

  it("rejects a wrong password and changes nothing", async () => {
    const response = await DELETE(request({ password: "wrong-password" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "Your password is not correct." });
    expect(m.memberFindMany).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("does not accept the email in place of the password for a password user", async () => {
    const response = await DELETE(request({ confirmEmail: "me@example.com" }));

    expect(response.status).toBe(400);
    nothingChanged();
  });

  it("rejects a wrong email for a Google-only user", async () => {
    m.getCurrentUser.mockResolvedValue({ id: USER_ID, email: "me@example.com", sessionVersion: 0, passwordHash: null });

    const response = await DELETE(request({ confirmEmail: "someone@example.com" }));

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "That email does not match the one on this account.",
    });
    nothingChanged();
  });

  it("accepts a Google-only user's email in any case and with spaces", async () => {
    m.getCurrentUser.mockResolvedValue({ id: USER_ID, email: "me@example.com", sessionVersion: 0, passwordHash: null });

    const response = await DELETE(request({ confirmEmail: "  ME@Example.com " }));

    expect(response.status).toBe(200);
    expect(m.userDelete).toHaveBeenCalledWith({ where: { id: USER_ID } });
  });

  it("is blocked with the workspace names and changes nothing", async () => {
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      {
        role: "owner",
        workspace: { id: "ws-a", name: "Surf Team", members: [{ userId: "u-2", role: "member", createdAt: day(2) }] },
      },
      {
        role: "owner",
        workspace: { id: "ws-b", name: "Shop", members: [{ userId: "u-3", role: "member", createdAt: day(2) }] },
      },
    ];

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "You are the only owner of Surf Team and Shop. Make another member an owner, or delete the workspace, then try again.",
    });
    nothingChanged();
  });

  // R6 review: deleting the account would leave an open undo window nothing
  // to put back, so it waits until the window closes.
  it("refuses while an email change can still be undone, before any Stripe call, and changes nothing", async () => {
    const until = new Date("2026-11-17T12:00:00.000Z");
    m.undoWindowUntil.mockResolvedValue(until);

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error:
        "You changed your email recently. You can delete the account after November 17, 2026, or undo the change from the link sent to your previous address.",
      until: until.toISOString(),
    });
    expect(m.undoWindowUntil).toHaveBeenCalledWith(expect.anything(), USER_ID, expect.any(Date));
    expect(m.payerRefusal).not.toHaveBeenCalled();
    nothingChanged();
  });

  it("refuses with 409 while a post publishes in a workspace that would be deleted", async () => {
    m.postJobFindFirst.mockResolvedValue({ id: "job-1" });

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "A post is still being sent. If a platform asked us to wait, this can take up to a day. You can delete once it has finished. Activity, in the workspace the post belongs to, shows how it is going.",
    });
    expect(m.postJobFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ workspaceId: { in: ["ws-personal"] } }) }),
    );
    nothingChanged();
  });

  // R5-security L2: the card of a person who pays for a surviving workspace's
  // plan would keep paying after the account is gone.
  it("refuses while the person pays for the plan of a workspace that survives, asking about those only", async () => {
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      {
        role: "owner",
        workspace: {
          id: "ws-co",
          name: "Co-owned",
          members: [{ userId: "u-early", role: "owner", createdAt: day(1) }],
        },
      },
    ];
    m.payerRefusal.mockResolvedValue({
      status: 409,
      error: "You pay for Co-owned's plan. Cancel it under Settings, Plan first (it stays active until the end of the period); another owner can then start their own plan.",
    });

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "You pay for Co-owned's plan. Cancel it under Settings, Plan first (it stays active until the end of the period); another owner can then start their own plan.",
    });
    expect(m.payerRefusal).toHaveBeenCalledWith({ userId: USER_ID, workspaceIds: ["ws-co"] });
    nothingChanged();
  });

  it("still succeeds when the files fail to delete after the commit, and leaves them queued", async () => {
    media = [{ id: "m1", workspaceId: "ws-personal", storageLocation: FILE("a") }];
    m.del.mockRejectedValue(new Error("blob down"));

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: true });
    expect(m.userDelete).toHaveBeenCalled();
    expect(m.queueCreate).toHaveBeenCalled();
    expect(m.queueDeleteMany).not.toHaveBeenCalled();
    expect(m.deliverAccountEmail).toHaveBeenCalled();
  });

  it("answers 500, changes nothing and deletes no file when the transaction fails", async () => {
    media = [{ id: "m1", workspaceId: "ws-personal", storageLocation: FILE("a") }];
    m.userDelete.mockRejectedValue(new Error("connection lost"));

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Could not delete your account. Nothing was changed. Try again.",
    });
    expect(m.callLog.at(-1)).toBe("rollback");
    expect(m.del).not.toHaveBeenCalled();
    expect(m.deliverAccountEmail).not.toHaveBeenCalled();
  });

  // R100-V: the connections that go with the account (its workspaces', and any
  // left in its name that no heir takes) are revoked at the platform. Reviewer
  // fix round 2: read and decided BEFORE the handover, while the connections
  // that pass to an heir are still in the leaver's name.
  it("reads the connections that go and decides the revokes before the handover, in the transaction; revokes after the commit", async () => {
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      {
        role: "member",
        workspace: { id: "ws-joined", name: "Joined", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] },
      },
    ];
    m.connectionFindMany.mockImplementation(async (args: { where: Record<string, unknown>; distinct?: unknown }) =>
      args.distinct ? [] : args.where.workspaceId ? [{ id: "conn-handed" }] : [],
    );

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(200);
    const tx = rv.connectionsBeingRemoved.mock.calls[0]?.[0];
    expect(rv.connectionsBeingRemoved).toHaveBeenCalledWith(tx, {
      OR: [{ workspaceId: { in: ["ws-personal"] } }, { userId: USER_ID, workspaceId: { notIn: ["ws-joined"] } }],
    });
    expect(rv.revokesAfterRemoval).toHaveBeenCalledWith(tx, REMOVED, { sameAccountIds: ["conn-handed"] });
    const firstHandover = m.callLog.findIndex((entry) => entry.startsWith("reassign socialConnection"));
    expect(firstHandover).toBeGreaterThan(0);
    expect(rv.steps.slice(0, 2)).toEqual([`read tokens at ${firstHandover}`, `check shared grant at ${firstHandover}`]);
    expect(rv.steps[2]).toMatch(/^after registered, after (commit|del |unqueue )/);
    expect(rv.revokeAtPlatform).not.toHaveBeenCalled();
    for (const callback of rv.afterCallbacks) await callback();
    expect(rv.revokeAtPlatform).toHaveBeenCalledTimes(1);
    expect(rv.revokeAtPlatform).toHaveBeenCalledWith(TARGETS);
  });

  describe("revokes decided with the real rules (reviewer fix round 2)", () => {
    /** Every connection there is, in whose name before the handover. */
    let conns: (ConnectionRow & { token: string | Error })[];

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import("@/server/connections/revokeAtPlatform")>(
        "@/server/connections/revokeAtPlatform",
      );
      rv.connectionsBeingRemoved.mockImplementation(actual.connectionsBeingRemoved);
      rv.revokesAfterRemoval.mockImplementation(actual.revokesAfterRemoval);
      const project = (row: ConnectionRow, select: Record<string, boolean>) =>
        Object.fromEntries(Object.keys(select).map((key) => [key, (row as Record<string, unknown>)[key]]));
      m.connectionFindMany.mockImplementation(
        async (args: { where: Record<string, unknown>; select: Record<string, boolean>; distinct?: unknown }) => {
          const hits = conns.filter((row) => matchesConnectionWhere(row, args.where));
          return args.distinct ? [...new Set(hits.map((row) => row.workspaceId))].map((workspaceId) => ({ workspaceId })) : hits.map((row) => project(row, args.select));
        },
      );
      m.connectionFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
        const found = conns.find((row) => row.id === where.id);
        if (found?.token instanceof Error) throw found.token;
        return found ? { accessToken: found.token, refreshToken: found.token } : null;
      });
      m.connectionFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
        const hit = conns.find((row) => matchesConnectionWhere(row, where));
        return hit ? { id: hit.id } : null;
      });
      // U owns W1 alone and co-owns W2 with u-co, who inherits U's rows there.
      memberships = [
        { role: "owner", workspace: { id: "ws-1", name: "W1", members: [] } },
        {
          role: "owner",
          workspace: { id: "ws-2", name: "W2", members: [{ userId: "u-co", role: "owner", createdAt: day(1) }] },
        },
      ];
    });

    const conn = (overrides: Partial<ConnectionRow & { token: string | Error }>) => ({
      id: "conn-w1-yt",
      platform: "youtube",
      userId: USER_ID,
      workspaceId: "ws-1",
      accountIdentifier: "Surf Channel",
      metadata: { channelId: "UC-1" },
      token: "old-refresh",
      ...overrides,
    });

    it("W1's YouTube goes, W2's Business Profile (connected by U) passes to the co-owner: no revoke, W2's connection kept", async () => {
      conns = [
        conn({}),
        conn({ id: "conn-w2-gbp", platform: "google_business_profile", workspaceId: "ws-2", accountIdentifier: "google_business_profile", metadata: { locationName: "accounts/9/locations/1" } }),
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(200);
      const removed = await rv.connectionsBeingRemoved.mock.results[0].value;
      expect(removed.map((row: { id: string }) => row.id)).toEqual(["conn-w1-yt"]);
      expect(m.connectionUpdateMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-2", userId: USER_ID }, data: { userId: "u-co" } });
      for (const callback of rv.afterCallbacks) await callback();
      expect(rv.revokeAtPlatform).toHaveBeenCalledWith([]);
    });

    it("a leaver with no other Google connection anywhere: W1's YouTube is revoked", async () => {
      conns = [conn({}), conn({ id: "conn-w2-tt", platform: "tiktok", workspaceId: "ws-2", accountIdentifier: "open-9", metadata: null })];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(200);
      for (const callback of rv.afterCallbacks) await callback();
      expect(rv.revokeAtPlatform).toHaveBeenCalledWith([
        expect.objectContaining({ connectionId: "conn-w1-yt", platform: "youtube", token: "old-refresh" }),
      ]);
    });

    it("a token that cannot be opened: the account is still deleted, with no revoke for that connection", async () => {
      conns = [conn({ token: new Error("Sealed secret is truncated or corrupt") })];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(200);
      expect(m.userDelete).toHaveBeenCalledTimes(1);
      expect(m.callLog).toContain("commit");
      for (const callback of rv.afterCallbacks) await callback();
      expect(rv.revokeAtPlatform).toHaveBeenCalledWith([]);
    });
  });

  it("locks, checks, queues and deletes in one transaction, deletes the user last, then the files", async () => {
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      {
        role: "owner",
        workspace: {
          id: "ws-co",
          name: "Co",
          members: [
            { userId: "u-late", role: "owner", createdAt: day(5) },
            { userId: "u-early", role: "owner", createdAt: day(2) },
          ],
        },
      },
      {
        role: "member",
        workspace: { id: "ws-joined", name: "Joined", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] },
      },
    ];
    media = [
      { id: "m1", workspaceId: "ws-personal", storageLocation: FILE("mine") },
      { id: "m2", workspaceId: "ws-co", storageLocation: FILE("co-file") },
      // Shared with a workspace that survives: never queued.
      { id: "m3", workspaceId: "ws-personal", storageLocation: FILE("shared") },
      { id: "m4", workspaceId: "ws-co", storageLocation: FILE("shared") },
    ];
    // R11-client-journey L4: two of the person's invite links were on in ws-co.
    m.inviteUpdateMany.mockImplementation(async (args: { where: { workspaceId?: string }; data: { revokedAt: unknown } }) => {
      m.callLog.push(`revoke workspaceInvite ${JSON.stringify(args.where)} ${args.data.revokedAt instanceof Date}`);
      return { count: args.where.workspaceId === "ws-co" ? 2 : 0 };
    });

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ deleted: true });

    const reassign = (model: string, workspaceId: string, toUserId: string) =>
      `reassign ${model} ${JSON.stringify({ where: { workspaceId, userId: USER_ID }, data: { userId: toUserId } })}`;
    // R88-N item 2: the posts move by a raw UPDATE of the owner column alone,
    // so their updatedAt (read as "when it failed") does not become now.
    const reassignPosts = (workspaceId: string, toUserId: string) =>
      `reassign postJob raw ${JSON.stringify({ sql: HANDOVER_SQL, values: [toUserId, workspaceId, USER_ID] })}`;
    expect(m.callLog).toEqual([
      "transaction",
      "lock ws-owners:ws-co",
      "lock ws-owners:ws-joined",
      "lock ws-owners:ws-personal",
      // Both candidates are locked (sorted); only the unshared one is queued.
      `lock ${FILE("mine")}`,
      `lock ${FILE("shared")}`,
      `queue ${FILE("mine")}`,
      reassign("socialConnection", "ws-co", "u-early"),
      // Review 27 Dec 2026: while the files still say whose they are.
      `leave out files ws-co ${USER_ID}`,
      reassign("mediaItem", "ws-co", "u-early"),
      reassignPosts("ws-co", "u-early"),
      reassign("postMetric", "ws-co", "u-early"),
      reassign("socialConnection", "ws-joined", "u-boss"),
      `leave out files ws-joined ${USER_ID}`,
      reassign("mediaItem", "ws-joined", "u-boss"),
      reassignPosts("ws-joined", "u-boss"),
      reassign("postMetric", "ws-joined", "u-boss"),
      // R5-security M1: in the same transaction, before the rows go.
      `copy usage ${JSON.stringify({ workspaceIds: ["ws-personal"], userId: USER_ID })}`,
      `delete workspaces ${JSON.stringify({ where: { id: { in: ["ws-personal"] } } })}`,
      `delete pendingConnection ${JSON.stringify({ where: { userId: USER_ID } })}`,
      `delete oAuthHandshake ${JSON.stringify({ where: { userId: USER_ID } })}`,
      // R10-client-journey L3: the links this person made stop working with the account;
      // R11-client-journey L4: counted in each workspace that carries on, then any left.
      `revoke workspaceInvite ${JSON.stringify({ workspaceId: "ws-co", createdById: USER_ID, revokedAt: null })} true`,
      `revoke workspaceInvite ${JSON.stringify({ workspaceId: "ws-joined", createdById: USER_ID, revokedAt: null })} true`,
      `revoke workspaceInvite ${JSON.stringify({ createdById: USER_ID, revokedAt: null })} true`,
      `delete user ${JSON.stringify({ where: { id: USER_ID } })}`,
      "commit",
      expect.stringMatching(/^del /),
      "unqueue q0",
    ]);
    expect(m.del).toHaveBeenCalledWith([FILE("mine")], expect.anything());
    // R5-security L1 (review): the owners left in a co-owned workspace hear
    // that the deleted owner had its client links; not for a workspace the
    // user was only a member of.
    expect(m.notice).toHaveBeenCalledTimes(1);
    expect(m.notice).toHaveBeenCalledWith({
      workspaceId: "ws-co",
      workspaceName: expect.any(String),
      formerOwnerId: USER_ID,
      formerOwnerName: "me@example.com",
      at: expect.any(Date),
      // R11-client-journey L4: the email says how many invite links went with the account.
      joinLinksRevoked: 2,
      deletedAccount: true,
    });
    expect(m.deliverAccountEmail).toHaveBeenCalledWith(
      "me@example.com",
      expect.objectContaining({ subject: "Your Vibe Socials account was deleted" }),
      "notice",
    );
  });

  it("reassigns rows in a workspace the user has left instead of letting them cascade", async () => {
    m.postJobFindMany.mockImplementation(async ({ where }: { where: { userId?: string } }) =>
      where.userId ? [{ workspaceId: "ws-left" }, { workspaceId: "ws-personal" }] : [],
    );
    m.workspaceFindMany.mockResolvedValue([
      { id: "ws-left", name: "Left", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] },
    ]);

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(200);
    expect(m.workspaceFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["ws-left"] } } }),
    );
    // R88-N item 2: no updateMany, which would stamp updatedAt = now on every post.
    expect(m.postJobUpdateMany).not.toHaveBeenCalled();
    expect(m.callLog).toContain(
      `reassign postJob raw ${JSON.stringify({ sql: HANDOVER_SQL, values: ["u-boss", "ws-left", USER_ID] })}`,
    );
    expect(m.workspaceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ws-personal"] } } });
  });

  it("never deletes a workspace the user does not solely own, whatever the body says", async () => {
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      {
        role: "member",
        workspace: { id: "ws-victim", name: "Victim", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] },
      },
    ];

    const response = await DELETE(
      request({ password: "right-password", workspaceId: "ws-victim", deleteWorkspaceIds: ["ws-victim"] }),
    );

    expect(response.status).toBe(200);
    expect(m.workspaceDeleteMany).toHaveBeenCalledTimes(1);
    expect(m.workspaceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["ws-personal"] } } });
    expect(m.memberFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: USER_ID } }));
  });

  it("deletes only the user when they own no workspace alone", async () => {
    memberships = [
      {
        role: "member",
        workspace: { id: "ws-joined", name: "Joined", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] },
      },
    ];

    const response = await DELETE(request({ password: "right-password" }));

    expect(response.status).toBe(200);
    expect(m.del).not.toHaveBeenCalled();
    expect(m.workspaceDeleteMany).toHaveBeenCalledWith({ where: { id: { in: [] } } });
    expect(m.userDelete).toHaveBeenCalledWith({ where: { id: USER_ID } });
  });

  // Red team 2026-12-24: signing up and deleting the same address in a loop emailed it each time.
  it("deletes the account without another email once the address had the day's deletion notices", async () => {
    memberships = [];
    noticeCapMock.mockResolvedValueOnce(false);

    expect((await DELETE(request({ password: "right-password" }))).status).toBe(200);
    expect(m.userDelete).toHaveBeenCalledWith({ where: { id: USER_ID } });
    expect(noticeCapMock).toHaveBeenLastCalledWith("account-deleted", expect.any(String));
    expect(m.deliverAccountEmail).not.toHaveBeenCalled();
  });

  describe("re-checks the plan inside the transaction", () => {
    const CHANGED =
      "Your workspaces changed while this was running. Nothing was deleted from your account. Try again.";
    const coOwned: Membership = {
      role: "owner",
      workspace: {
        id: "ws-co",
        name: "Co",
        members: [{ userId: "u-co", role: "owner", createdAt: day(2) }],
      },
    };

    function nothingWritten() {
      expect(m.callLog.at(-1)).toBe("rollback");
      expect(m.callLog.some((line) => line.startsWith("reassign postJob"))).toBe(false);
      for (const mock of [
        m.del,
        m.queueCreate,
        m.connectionUpdateMany,
        m.mediaUpdateMany,
        m.postJobUpdateMany,
        m.metricUpdateMany,
        m.workspaceDeleteMany,
        m.pendingDeleteMany,
        m.handshakeDeleteMany,
        m.userDelete,
      ]) {
        expect(mock).not.toHaveBeenCalled();
      }
    }

    it("refuses when the co-owner who was to receive the rows left after the plan was read", async () => {
      memberships = [memberships[0], coOwned];
      freshMemberships = [
        memberships[0],
        { role: "owner", workspace: { ...coOwned.workspace, members: [{ userId: "u-member", role: "member", createdAt: day(3) }] } },
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      expect(m.callLog).toContain("lock ws-owners:ws-co");
      nothingWritten();
    });

    it("refuses when the heir is no longer an owner and another owner took their place", async () => {
      memberships = [memberships[0], coOwned];
      freshMemberships = [
        memberships[0],
        {
          role: "owner",
          workspace: {
            ...coOwned.workspace,
            members: [
              { userId: "u-co", role: "member", createdAt: day(2) },
              { userId: "u-new", role: "owner", createdAt: day(4) },
            ],
          },
        },
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      nothingWritten();
    });

    it("refuses when the heir demoted themselves and is still the longest-standing member", async () => {
      // W: owners U (the user) and H, member M. The first plan hands U's rows
      // to H. H steps down before the lock: by user id alone H is still the
      // heir (the member fallback), but U is now the only owner of a workspace
      // with members, so deleting U would leave W with no owner.
      const before: Membership = {
        role: "owner",
        workspace: {
          id: "ws-w",
          name: "W",
          members: [
            { userId: "u-h", role: "owner", createdAt: day(2) },
            { userId: "u-m", role: "member", createdAt: day(3) },
          ],
        },
      };
      memberships = [memberships[0], before];
      freshMemberships = [
        memberships[0],
        {
          role: "owner",
          workspace: {
            ...before.workspace,
            members: [
              { userId: "u-h", role: "member", createdAt: day(2) },
              { userId: "u-m", role: "member", createdAt: day(3) },
            ],
          },
        },
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      nothingWritten();
    });

    it("refuses when a workspace to be deleted gained a member", async () => {
      freshMemberships = [
        {
          role: "owner",
          workspace: { id: "ws-personal", name: "Personal", members: [{ userId: "u-x", role: "member", createdAt: day(5) }] },
        },
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      nothingWritten();
    });

    it("refuses when the user joined a workspace after the first plan, and locks it too, sorted", async () => {
      freshMemberships = [
        memberships[0],
        {
          role: "member",
          workspace: { id: "ws-new", name: "New", members: [{ userId: "u-z", role: "owner", createdAt: day(1) }] },
        },
      ];

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({ error: CHANGED });
      expect(m.callLog.filter((entry) => entry.startsWith("lock "))).toEqual([
        "lock ws-owners:ws-new",
        "lock ws-owners:ws-personal",
      ]);
      nothingWritten();
    });

    it("checks for a publishing post inside the transaction, after the locks", async () => {
      media = [{ id: "m1", workspaceId: "ws-personal", storageLocation: FILE("a") }];
      m.postJobFindFirst.mockImplementation(async () => {
        m.callLog.push("check publishing");
        return { id: "job-1" };
      });

      const response = await DELETE(request({ password: "right-password" }));

      expect(response.status).toBe(409);
      expect(m.callLog).toEqual([
        "transaction",
        "lock ws-owners:ws-personal",
        "check publishing",
        "rollback",
      ]);
      nothingWritten();
    });
  });
});

// R118-P item 5: the connections the person made with their own sign-in pass
// to an heir but keep posting on that person's sign-in, so the owners of each
// workspace that carries on are told, with the rows read before the handover.
describe("DELETE /api/auth/account: the owners hear about the person's own connections", () => {
  const OWN_CO = { id: "c1", workspaceId: "ws-co", platform: "instagram", accountIdentifier: "1", metadata: { username: "co.ig" }, needsReconnect: false };
  const LINK_CO = {
    id: "c2",
    workspaceId: "ws-co",
    platform: "youtube",
    accountIdentifier: "UC1",
    metadata: { username: "Client", viaConnectLink: true },
    needsReconnect: false,
  };
  const OWN_JOINED = { id: "c3", workspaceId: "ws-joined", platform: "x", accountIdentifier: "joined_x", metadata: null, needsReconnect: false };

  beforeEach(() => {
    leaver.notice.mockReset();
    leaver.notice.mockImplementation(async () => {
      m.callLog.push("leaver notice");
    });
    memberships = [
      { role: "owner", workspace: { id: "ws-personal", name: "Personal", members: [] } },
      { role: "owner", workspace: { id: "ws-co", name: "Co", members: [{ userId: "u-early", role: "owner", createdAt: day(2) }] } },
      { role: "member", workspace: { id: "ws-joined", name: "Joined", members: [{ userId: "u-boss", role: "owner", createdAt: day(1) }] } },
    ];
    m.connectionFindMany.mockImplementation(async (args: { where: { workspaceId?: { in?: string[] } }; distinct?: unknown }) =>
      args.distinct ? [] : args.where.workspaceId?.in ? [OWN_CO, LINK_CO, OWN_JOINED] : [],
    );
  });

  it("emails each workspace that carries on, after the commit, with that workspace's rows and the person's label", async () => {
    expect((await DELETE(request({ password: "right-password" }))).status).toBe(200);

    expect(leaver.notice).toHaveBeenCalledTimes(2);
    expect(leaver.notice).toHaveBeenCalledWith({
      workspaceId: "ws-co",
      workspaceName: "Co",
      leaverId: USER_ID,
      leaverName: "me@example.com",
      how: "deletedAccount",
      at: expect.any(Date),
      connections: [OWN_CO, LINK_CO],
    });
    expect(leaver.notice).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "ws-joined", workspaceName: "Joined", connections: [OWN_JOINED] }),
    );
    expect(m.callLog.indexOf("commit")).toBeLessThan(m.callLog.indexOf("leaver notice"));
    // Read before the rows passed to the heirs.
    const read = m.connectionFindMany.mock.calls.find(([args]) => !args.distinct && args.where.workspaceId?.in);
    expect(read?.[0]).toEqual(
      expect.objectContaining({ where: { userId: USER_ID, workspaceId: { in: ["ws-co", "ws-joined"] } } }),
    );
  });

  it("no email for a workspace where the person had no connection", async () => {
    m.connectionFindMany.mockImplementation(async (args: { where: { workspaceId?: { in?: string[] } }; distinct?: unknown }) =>
      args.distinct ? [] : args.where.workspaceId?.in ? [OWN_CO] : [],
    );

    expect((await DELETE(request({ password: "right-password" }))).status).toBe(200);
    expect(leaver.notice).toHaveBeenCalledTimes(1);
    expect(leaver.notice).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws-co" }));
  });

  it("nothing when the deletion was refused", async () => {
    m.getCurrentUser.mockResolvedValue({ id: USER_ID, email: "me@example.com", sessionVersion: 0, passwordHash });
    expect((await DELETE(request({ password: "wrong-password" }))).status).toBe(400);
    expect(leaver.notice).not.toHaveBeenCalled();
  });
});

// Red team follow-up 2026-12-24: a request held open past a password reset must not erase the account.
it("signed out by a reset while the request was open: the signed-out answer, nothing changed", async () => {
  session.version = 1;
  const response = await DELETE(request({ password: "right-password" }));
  expect(response.status).toBe(401);
  expect(response.headers.get("x-signed-out")).toBe("1");
  expect(m.callLog).toContain("rollback");
  expect(m.deliverAccountEmail).not.toHaveBeenCalled();
  nothingChanged();
});
