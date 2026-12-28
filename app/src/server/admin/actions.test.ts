import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  executeRaw: vi.fn(),
  workspaceFindUnique: vi.fn(),
  workspaceUpdate: vi.fn(),
  actionCreate: vi.fn(),
  transaction: vi.fn(),
  connectionDeleteMany: vi.fn(),
  connectionFindFirst: vi.fn(),
  connectionFindMany: vi.fn(),
  connectionFindUnique: vi.fn(),
  metricDeleteMany: vi.fn(),
  pendingDeleteMany: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  const tx = {
    $executeRaw: db.executeRaw,
    workspace: { findUnique: db.workspaceFindUnique, update: db.workspaceUpdate },
    adminAction: { create: db.actionCreate },
    socialConnection: {
      deleteMany: db.connectionDeleteMany,
      findFirst: db.connectionFindFirst,
      findMany: db.connectionFindMany,
      findUnique: db.connectionFindUnique,
    },
    postMetric: { deleteMany: db.metricDeleteMany },
    pendingConnection: { deleteMany: db.pendingDeleteMany },
  };
  return {
    prisma: {
      $transaction: (callback: (client: unknown) => unknown) => {
        db.transaction();
        return callback(tx);
      },
    },
  };
});

// R100-V: the platform revoke's own rules are in server/connections/revokeAtPlatform.test.ts.
const rv = vi.hoisted(() => ({ connectionsBeingRemoved: vi.fn(), revokesAfterRemoval: vi.fn(), steps: [] as string[] }));
vi.mock("@/server/connections/revokeAtPlatform", () => ({
  connectionsBeingRemoved: rv.connectionsBeingRemoved,
  revokesAfterRemoval: rv.revokesAfterRemoval,
}));

import {
  disconnectWorkspacePlatform,
  LIMIT_FIELDS,
  pauseWorkspace,
  resumeWorkspace,
  setWorkspaceLimits,
  validateLimitsBody,
  validateDisconnectBody,
  validatePauseBody,
} from "./actions";

const OPS = { userId: "op-1", email: "ops@example.com" };
const OPS_2 = { userId: "op-2", email: "second@example.com" };
const NOW = new Date("2026-11-10T12:00:00Z");

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: "ws-1",
    name: "Surf Co",
    limitPostsPerDay: null,
    limitXPostsPerMonth: 30,
    limitYoutubeUploadsPerDay: null,
    limitStorageMb: null,
    pausedAt: null,
    pausedReason: null,
    ...overrides,
  };
}

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.workspaceUpdate.mockResolvedValue({});
  db.actionCreate.mockResolvedValue({ id: "act-1" });
});

describe("validateLimitsBody", () => {
  it("accepts numbers within bounds and null for the default", () => {
    expect(
      validateLimitsBody({
        limitPostsPerDay: 0,
        limitXPostsPerMonth: 100_000,
        limitYoutubeUploadsPerDay: null,
        limitStorageMb: 1_000_000,
      }),
    ).toEqual({
      ok: true,
      limits: {
        limitPostsPerDay: 0,
        limitXPostsPerMonth: 100_000,
        limitYoutubeUploadsPerDay: null,
        limitStorageMb: 1_000_000,
      },
    });
    expect(validateLimitsBody({ limitStorageMb: null })).toEqual({ ok: true, limits: { limitStorageMb: null } });
  });

  it.each([
    [{ limitPostsPerDay: -1 }],
    [{ limitPostsPerDay: 100_001 }],
    [{ limitXPostsPerMonth: 1.5 }],
    [{ limitYoutubeUploadsPerDay: "10" }],
    [{ limitStorageMb: 1_000_001 }],
    [{ limitStorageMb: Number.NaN }],
    [{ limitPostsPerDay: 5, somethingElse: 1 }],
    [{}],
    [null],
    [[1]],
  ])("refuses %j", (body) => {
    const result = validateLimitsBody(body);
    expect(result.ok).toBe(false);
  });

  it("names the four override columns", () => {
    expect(LIMIT_FIELDS).toEqual([
      "limitPostsPerDay",
      "limitXPostsPerMonth",
      "limitYoutubeUploadsPerDay",
      "limitStorageMb",
    ]);
  });
});

describe("validatePauseBody", () => {
  it("requires a reason", () => {
    expect(validatePauseBody({}).ok).toBe(false);
    expect(validatePauseBody({ reason: "   " }).ok).toBe(false);
    expect(validatePauseBody({ reason: 5 }).ok).toBe(false);
    expect(validatePauseBody(null).ok).toBe(false);
  });

  it("trims it and allows at most 300 characters of plain text on one line", () => {
    expect(validatePauseBody({ reason: "  Unpaid invoice.  " })).toEqual({ ok: true, reason: "Unpaid invoice." });
    expect(validatePauseBody({ reason: "a".repeat(300) }).ok).toBe(true);
    expect(validatePauseBody({ reason: "a".repeat(301) }).ok).toBe(false);
  });

  // R56 security-billing-2 L1: the field turned only line breaks into spaces,
  // so a pasted tab was refused with "Write the reason on one line." and the
  // field showed nothing to fix. Both sides now turn every control character
  // into a space, a run of them into one.
  it("saves a tab inside the reason as a space", () => {
    expect(validatePauseBody({ reason: "Unpaid\tinvoice" })).toEqual({ ok: true, reason: "Unpaid invoice" });
    expect(validatePauseBody({ reason: "bell\u0007 rang" })).toEqual({ ok: true, reason: "bell  rang" });
  });

  it("turns line breaks into one space, as the field does", () => {
    expect(validatePauseBody({ reason: "two\r\nlines\n" })).toEqual({ ok: true, reason: "two lines" });
  });

  it("refuses a reason of only control characters as empty", () => {
    expect(validatePauseBody({ reason: "\t\r\n\u0007\u007f" })).toEqual({
      ok: false,
      error: "Give a reason. The workspace's members will read it.",
    });
  });
});

describe("setWorkspaceLimits", () => {
  it("sets and clears in one transaction, under the row lock, and records old and new", async () => {
    db.workspaceFindUnique.mockResolvedValue(row());

    const result = await setWorkspaceLimits({
      operator: OPS,
      workspaceId: "ws-1",
      limits: { limitPostsPerDay: 50, limitXPostsPerMonth: null },
    });

    expect(result).toEqual({ status: "changed" });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.executeRaw).toHaveBeenCalledTimes(1);
    expect(db.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.workspaceFindUnique.mock.invocationCallOrder[0],
    );
    expect(db.workspaceUpdate).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { limitPostsPerDay: 50, limitXPostsPerMonth: null },
    });
    expect(db.actionCreate).toHaveBeenCalledWith({
      data: {
        operatorUserId: "op-1",
        operatorEmail: "ops@example.com",
        workspaceId: "ws-1",
        workspaceName: "Surf Co",
        action: "limits",
        detail: {
          old: { limitPostsPerDay: null, limitXPostsPerMonth: 30 },
          new: { limitPostsPerDay: 50, limitXPostsPerMonth: null },
        },
      },
      select: { id: true },
    });
  });

  it("changes only the keys present, so another operator's edit to a different limit survives", async () => {
    // Another operator set posts per day to 80 after this page was loaded.
    db.workspaceFindUnique.mockResolvedValue(row({ limitPostsPerDay: 80 }));

    await setWorkspaceLimits({ operator: OPS, workspaceId: "ws-1", limits: { limitStorageMb: 2048 } });

    expect(db.workspaceUpdate).toHaveBeenCalledWith({ where: { id: "ws-1" }, data: { limitStorageMb: 2048 } });
    expect(db.actionCreate.mock.calls[0][0].data.detail).toEqual({
      old: { limitStorageMb: null },
      new: { limitStorageMb: 2048 },
    });
  });

  it("records a second operator's change under their own email", async () => {
    db.workspaceFindUnique.mockResolvedValue(row({ limitPostsPerDay: 50 }));
    await setWorkspaceLimits({ operator: OPS_2, workspaceId: "ws-1", limits: { limitPostsPerDay: 60 } });
    expect(db.actionCreate.mock.calls[0][0].data).toMatchObject({
      operatorUserId: "op-2",
      operatorEmail: "second@example.com",
      detail: { old: { limitPostsPerDay: 50 }, new: { limitPostsPerDay: 60 } },
    });
  });

  it("writes and records nothing when nothing changes", async () => {
    db.workspaceFindUnique.mockResolvedValue(row());
    expect(
      await setWorkspaceLimits({ operator: OPS, workspaceId: "ws-1", limits: { limitXPostsPerMonth: 30 } }),
    ).toEqual({ status: "unchanged" });
    expect(db.workspaceUpdate).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("answers not found for a workspace that does not exist", async () => {
    db.workspaceFindUnique.mockResolvedValue(null);
    expect(
      await setWorkspaceLimits({ operator: OPS, workspaceId: "nope", limits: { limitPostsPerDay: 1 } }),
    ).toEqual({ status: "not_found" });
    expect(db.actionCreate).not.toHaveBeenCalled();
  });
});

describe("pauseWorkspace", () => {
  it("pauses and records it in one transaction", async () => {
    db.workspaceFindUnique.mockResolvedValue(row());

    const result = await pauseWorkspace({ operator: OPS, workspaceId: "ws-1", reason: "Unpaid invoice.", now: NOW });

    expect(result).toEqual({ status: "changed", actionId: "act-1", workspaceName: "Surf Co" });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.workspaceUpdate).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { pausedAt: NOW, pausedReason: "Unpaid invoice." },
    });
    expect(db.actionCreate.mock.calls[0][0].data).toEqual({
      operatorUserId: "op-1",
      operatorEmail: "ops@example.com",
      workspaceId: "ws-1",
      workspaceName: "Surf Co",
      action: "pause",
      detail: {
        old: { pausedAt: null, pausedReason: null },
        new: { pausedAt: NOW.toISOString(), pausedReason: "Unpaid invoice." },
      },
    });
  });

  it("changes and records nothing for a workspace already paused", async () => {
    db.workspaceFindUnique.mockResolvedValue(row({ pausedAt: NOW, pausedReason: "First." }));
    expect(await pauseWorkspace({ operator: OPS, workspaceId: "ws-1", reason: "Second.", now: NOW })).toEqual({
      status: "unchanged",
    });
    expect(db.workspaceUpdate).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("answers not found for a workspace that does not exist", async () => {
    db.workspaceFindUnique.mockResolvedValue(null);
    expect(await pauseWorkspace({ operator: OPS, workspaceId: "x", reason: "r", now: NOW })).toEqual({
      status: "not_found",
    });
  });
});

describe("resumeWorkspace", () => {
  it("clears the pause and records the old values", async () => {
    db.workspaceFindUnique.mockResolvedValue(row({ pausedAt: NOW, pausedReason: "Unpaid invoice." }));

    const result = await resumeWorkspace({ operator: OPS, workspaceId: "ws-1" });

    expect(result).toEqual({ status: "changed", actionId: "act-1", workspaceName: "Surf Co" });
    expect(db.workspaceUpdate).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      data: { pausedAt: null, pausedReason: null },
    });
    expect(db.actionCreate.mock.calls[0][0].data).toMatchObject({
      action: "resume",
      detail: {
        old: { pausedAt: NOW.toISOString(), pausedReason: "Unpaid invoice." },
        new: { pausedAt: null, pausedReason: null },
      },
    });
  });

  it("changes and records nothing for a workspace that is not paused", async () => {
    db.workspaceFindUnique.mockResolvedValue(row());
    expect(await resumeWorkspace({ operator: OPS, workspaceId: "ws-1" })).toEqual({ status: "unchanged" });
    expect(db.workspaceUpdate).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });
});

// R85-S item 4: the operator disconnects a platform, as the owner's Disconnect does.
describe("validateDisconnectBody", () => {
  it("takes one of the app's platforms and the id of the connection the page showed", () => {
    expect(validateDisconnectBody({ platform: "instagram", connectionId: "conn-1" })).toEqual({
      ok: true,
      platform: "instagram",
      connectionId: "conn-1",
    });
  });

  it.each([
    [{}],
    [{ platform: "myspace", connectionId: "conn-1" }],
    [{ platform: 5, connectionId: "conn-1" }],
    [{ platform: "x" }],
    [{ platform: "x", connectionId: "" }],
    [{ platform: "x", connectionId: 5 }],
    [null],
    [["x"]],
  ])("refuses %j", (body) => {
    expect(validateDisconnectBody(body).ok).toBe(false);
  });
});

describe("disconnectWorkspacePlatform", () => {
  beforeEach(() => {
    db.workspaceFindUnique.mockResolvedValue(row());
    db.connectionDeleteMany.mockResolvedValue({ count: 1 });
    db.metricDeleteMany.mockResolvedValue({ count: 4 });
    db.pendingDeleteMany.mockResolvedValue({ count: 0 });
    db.connectionFindFirst.mockResolvedValue(null);
    rv.steps = [];
    rv.connectionsBeingRemoved.mockReset().mockImplementation(async () => {
      rv.steps.push("read tokens");
      return [REMOVED];
    });
    db.connectionDeleteMany.mockImplementation(async () => {
      rv.steps.push("delete");
      return { count: 1 };
    });
    rv.revokesAfterRemoval.mockReset().mockImplementation(async () => {
      rv.steps.push("check shared grant");
      return [TARGET];
    });
  });

  const REMOVED = { id: "conn-1", platform: "youtube", workspaceId: "ws-1", refreshToken: "old-refresh" };
  const TARGET = { connectionId: "conn-1", workspaceId: "ws-1", platform: "youtube", token: "old-refresh" };

  it("R100-V: reads the tokens and checks for a shared grant in its transaction, and hands back the revokes to send", async () => {
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "youtube", connectionId: "conn-1" });
    expect(result).toEqual({ status: "changed", actionId: "act-1", workspaceName: "Surf Co", revokes: [TARGET] });
    const tx = rv.connectionsBeingRemoved.mock.calls[0][0];
    expect(rv.connectionsBeingRemoved).toHaveBeenCalledWith(tx, { id: "conn-1", workspaceId: "ws-1", platform: "youtube" });
    expect(rv.revokesAfterRemoval).toHaveBeenCalledWith(tx, [REMOVED]);
    expect(rv.steps).toEqual(["read tokens", "delete", "check shared grant"]);
  });

  it("R100-V: a token that cannot be opened: the disconnect is done and recorded, with no revoke for it", async () => {
    const actual = await vi.importActual<typeof import("@/server/connections/revokeAtPlatform")>(
      "@/server/connections/revokeAtPlatform",
    );
    rv.connectionsBeingRemoved.mockImplementation(actual.connectionsBeingRemoved);
    rv.revokesAfterRemoval.mockImplementation(actual.revokesAfterRemoval);
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-1", platform: "tiktok", userId: "user-1", workspaceId: "ws-1", accountIdentifier: "open-1", metadata: null },
    ]);
    db.connectionFindUnique.mockRejectedValue(new Error("Sealed secret is truncated or corrupt"));
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "tiktok", connectionId: "conn-1" });
    expect(result).toEqual({ status: "changed", actionId: "act-1", workspaceName: "Surf Co", revokes: [] });
    expect(db.actionCreate).toHaveBeenCalledTimes(1);
  });

  it("R100-V: an account connected since is not revoked", async () => {
    db.connectionDeleteMany.mockResolvedValue({ count: 0 });
    rv.connectionsBeingRemoved.mockResolvedValue([]);
    db.connectionFindFirst.mockImplementation(async (args: { where: { id?: string } }) => (args.where.id ? null : { id: "conn-2" }));
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "youtube", connectionId: "conn-1" });
    expect(result).toEqual({ status: "replaced" });
    expect(rv.revokesAfterRemoval).not.toHaveBeenCalled();
  });

  it("refuses an account connected since the page loaded, deleting and recording nothing", async () => {
    db.connectionDeleteMany.mockResolvedValue({ count: 0 });
    // Another account holds the platform now; the page's id is no connection of the workspace.
    db.connectionFindFirst.mockImplementation(async (args: { where: { id?: string } }) =>
      args.where.id ? null : { id: "conn-2" },
    );
    const result = await disconnectWorkspacePlatform({
      operator: OPS,
      workspaceId: "ws-1",
      platform: "instagram",
      connectionId: "conn-1",
    });
    expect(result).toEqual({ status: "replaced" });
    expect(db.connectionFindFirst).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", platform: "instagram" },
      select: { id: true },
    });
    expect(db.metricDeleteMany).not.toHaveBeenCalled();
    expect(db.pendingDeleteMany).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("deletes the connection (its tokens), its numbers and any unfinished choice, under the workspace lock, and records it", async () => {
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "instagram", connectionId: "conn-1" });
    expect(result).toEqual({ status: "changed", actionId: "act-1", workspaceName: "Surf Co", revokes: [TARGET] });
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(db.executeRaw).toHaveBeenCalledTimes(1);
    expect(db.connectionDeleteMany).toHaveBeenCalledWith({
      where: { id: "conn-1", workspaceId: "ws-1", platform: "instagram" },
    });
    expect(db.metricDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "instagram" } });
    expect(db.pendingDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "instagram" } });
    expect(db.actionCreate).toHaveBeenCalledWith({
      data: {
        operatorUserId: "op-1",
        operatorEmail: "ops@example.com",
        workspaceId: "ws-1",
        workspaceName: "Surf Co",
        action: "disconnect",
        detail: { old: { platform: "instagram", connected: true }, new: { platform: "instagram", connected: false } },
      },
      select: { id: true },
    });
  });

  // LocationMetricDaily was emptied on 2026-12-28: the database mock here has no such table.
  it("Google Business Profile: deletes what any platform's does, and does not touch the old listing table", async () => {
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "google_business_profile", connectionId: "conn-1" });
    expect(result).toMatchObject({ status: "changed" });
    expect(db.metricDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "google_business_profile" } });
    expect(db.pendingDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "google_business_profile" } });
  });

  // R85-S fix round 2: a pinned delete that removed nothing changes nothing else.
  it("with nothing connected now, deletes no numbers or unfinished choice, records nothing", async () => {
    db.connectionDeleteMany.mockResolvedValue({ count: 0 });
    db.pendingDeleteMany.mockResolvedValue({ count: 1 });
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "x", connectionId: "conn-1" });
    expect(result).toEqual({ status: "unchanged" });
    expect(db.metricDeleteMany).not.toHaveBeenCalled();
    expect(db.pendingDeleteMany).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("an id of this workspace's connection on another platform is wrong_platform, changing nothing", async () => {
    db.connectionDeleteMany.mockResolvedValue({ count: 0 });
    db.connectionFindFirst.mockImplementation(async (args: { where: { id?: string } }) =>
      args.where.id ? { id: "conn-1" } : { id: "conn-x" },
    );
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "x", connectionId: "conn-1" });
    expect(result).toEqual({ status: "wrong_platform" });
    expect(db.metricDeleteMany).not.toHaveBeenCalled();
    expect(db.pendingDeleteMany).not.toHaveBeenCalled();
    expect(db.actionCreate).not.toHaveBeenCalled();
  });

  it("the normal pinned disconnect still removes the unfinished choice and the numbers", async () => {
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "ws-1", platform: "x", connectionId: "conn-1" });
    expect(result.status).toBe("changed");
    expect(db.metricDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "x" } });
    expect(db.pendingDeleteMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1", platform: "x" } });
  });

  it("is not_found for a workspace that does not exist, deleting nothing", async () => {
    db.workspaceFindUnique.mockResolvedValue(null);
    const result = await disconnectWorkspacePlatform({ operator: OPS, workspaceId: "nope", platform: "x", connectionId: "conn-1" });
    expect(result).toEqual({ status: "not_found" });
    expect(db.connectionDeleteMany).not.toHaveBeenCalled();
  });
});
