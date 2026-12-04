import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 2026-11-01 scale audit (W6): the three AI routes cap their prompt fields,
// share a per-workspace daily quota and time out the provider call. These are
// the shared pieces. `checkRateLimit` is mocked so the real limiter (and with
// it Prisma / DATABASE_URL) is never loaded.
const { checkRateLimitMock, memberFindManyMock, entryFindManyMock, workspaceFindUniqueMock, notifyOperatorMock } =
  vi.hoisted(() => ({
    checkRateLimitMock: vi.fn(),
    memberFindManyMock: vi.fn(),
    entryFindManyMock: vi.fn(),
    workspaceFindUniqueMock: vi.fn(),
    notifyOperatorMock: vi.fn(async () => {}),
  }));

vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceMember: { findMany: memberFindManyMock },
    rateLimitEntry: { findMany: entryFindManyMock },
    workspace: { findUnique: workspaceFindUniqueMock },
  },
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: notifyOperatorMock }));

/** R85-A: an owner whose email is confirmed and who signed up long ago: the full allowance. */
const ESTABLISHED = { emailVerifiedAt: new Date("2026-10-01T00:00:00Z"), createdAt: new Date("2026-10-01T00:00:00Z") };

import {
  AI_LIMITS,
  AI_PROVIDER_TIMEOUT_MS,
  aiInputTooLongMessage,
  aiInputTooLongResponse,
  aiTimeoutResponse,
  aiWorkspaceLimitResponse,
  checkWorkspaceAiQuota,
  findOverlongAiField,
  isAiTimeoutError,
} from "./aiGuards";

beforeEach(() => {
  checkRateLimitMock.mockReset();
  memberFindManyMock.mockReset();
  memberFindManyMock.mockResolvedValue([]);
  entryFindManyMock.mockReset();
  entryFindManyMock.mockResolvedValue([]);
  workspaceFindUniqueMock.mockReset();
  workspaceFindUniqueMock.mockResolvedValue({ billingExempt: false });
  notifyOperatorMock.mockClear();
  vi.unstubAllEnvs();
});

describe("AI_LIMITS", () => {
  it("pins the audited numbers", () => {
    expect(AI_LIMITS).toEqual({
      caption: 2200,
      shortField: 40,
      reviewComment: 5000,
      name: 200,
      workspaceDailyCalls: 200,
      ownerDailyCalls: 400,
      newAccountOwnerDailyCalls: 20,
      newAccountPoolDailyCalls: 300,
    });
    expect(AI_PROVIDER_TIMEOUT_MS).toBe(20_000);
  });
});

describe("findOverlongAiField", () => {
  it("passes a string of exactly max characters", () => {
    expect(
      findOverlongAiField([{ field: "caption", value: "a".repeat(2200), max: AI_LIMITS.caption }]),
    ).toBeNull();
  });

  it("fails a string one character over max and names the field", () => {
    expect(
      findOverlongAiField([{ field: "caption", value: "a".repeat(2201), max: AI_LIMITS.caption }]),
    ).toEqual({ field: "caption", max: 2200 });
  });

  it("ignores non-strings (existing type validation owns them)", () => {
    expect(
      findOverlongAiField([
        { field: "tone", value: undefined, max: 40 },
        { field: "tone", value: null, max: 40 },
        { field: "tone", value: 12345678901234567890, max: 3 },
        { field: "tone", value: ["x".repeat(100)], max: 3 },
        { field: "tone", value: { a: "x".repeat(100) }, max: 3 },
      ]),
    ).toBeNull();
  });

  it("returns the first offender when several are over", () => {
    expect(
      findOverlongAiField([
        { field: "platform", value: "ok", max: 40 },
        { field: "language", value: "x".repeat(41), max: 40 },
        { field: "tone", value: "y".repeat(99), max: 40 },
      ]),
    ).toEqual({ field: "language", max: 40 });
  });
});

describe("aiInputTooLongResponse", () => {
  it("is a 400 { code, error } with the field's own sentence", async () => {
    const response = aiInputTooLongResponse({ field: "comment", max: 5000 });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      code: "AI_INPUT_TOO_LONG",
      error: "This review is too long for the AI (5,000 characters at most). Write the reply yourself.",
    });
  });
});

// R46 pages-a L1 (second half): Create shows this sentence word for word, so
// it is written for people, with the number in thousands.
describe("aiInputTooLongMessage", () => {
  it("gives each field its own plain sentence", () => {
    expect(aiInputTooLongMessage("caption", 2200)).toBe(
      "This caption is too long for the AI (2,200 characters at most). Your caption is unchanged. Shorten it, or edit it yourself.",
    );
    expect(aiInputTooLongMessage("comment", 5000)).toBe(
      "This review is too long for the AI (5,000 characters at most). Write the reply yourself.",
    );
    expect(aiInputTooLongMessage("reviewerName", 200)).toBe(
      "The reviewer's name is too long for the AI (200 characters at most). Write the reply yourself.",
    );
    expect(aiInputTooLongMessage("businessName", 200)).toBe(
      "The business name is too long for the AI (200 characters at most). Write the reply yourself.",
    );
    expect(aiInputTooLongMessage("tone", 40)).toBe(
      "The tone is too long for the AI (40 characters at most). Shorten it, then try again.",
    );
    expect(aiInputTooLongMessage("language", 40)).toBe(
      "The language is too long for the AI (40 characters at most). Shorten it, then try again.",
    );
    expect(aiInputTooLongMessage("blobUrl", 2200)).toBe(
      "This photo's address is too long for the AI (2,200 characters at most). Write the caption yourself, or upload the photo again.",
    );
  });

  it("a field nobody types says the request couldn't be read and the step that works", () => {
    for (const field of ["platform", "mimeType", "starRating", "somethingNew"]) {
      expect(aiInputTooLongMessage(field, 40), field).toBe(
        "The AI couldn't take this request: part of it is too long. Reload the page, then try again.",
      );
    }
  });

  it("never names a field the way the code does", () => {
    for (const field of ["caption", "comment", "reviewerName", "businessName", "tone", "language", "blobUrl", "mimeType"]) {
      expect(aiInputTooLongMessage(field, 2200)).not.toMatch(/\(max |reviewerName|businessName|blobUrl|mimeType/);
    }
  });
});

describe("checkWorkspaceAiQuota", () => {
  it("counts per workspace against the daily limit in a 24 h window, failing closed", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: true });

    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });

    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "ai:workspace:ws-1",
        limit: AI_LIMITS.workspaceDailyCalls,
        windowMs: 24 * 60 * 60 * 1000,
        failClosed: true,
      }),
    );
  });

  it("passes the limiter's retryAfterSeconds through when the quota is spent", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 4321 });

    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 4321,
      budget: "workspace",
    });
  });

  it("keeps workspaces apart (different workspace, different key)", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: true });

    await checkWorkspaceAiQuota("ws-a");
    await checkWorkspaceAiQuota("ws-b");

    const keys = checkRateLimitMock.mock.calls.map(([opts]) => opts.userId);
    expect(keys).toEqual(["ai:workspace:ws-a", "ai:workspace:ws-b"]);
  });

  // R5-security M1: a person's workspaces share one AI budget as well, so
  // making more workspaces does not make more AI calls.
  it("counts each owner of the workspace too, against one budget across all their workspaces", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: true });
    memberFindManyMock.mockResolvedValue([
      { userId: "owner-1", user: { email: "one@example.com", ...ESTABLISHED } },
      { userId: "owner-2", user: { email: "two@example.com", ...ESTABLISHED } },
    ]);

    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });

    expect(memberFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "owner" },
      select: { userId: true, user: { select: { email: true, emailVerifiedAt: true, name: true, createdAt: true } } },
    });
    expect(checkRateLimitMock.mock.calls.map(([opts]) => opts)).toEqual([
      expect.objectContaining({ userId: "ai:workspace:ws-1" }),
      {
        userId: "ai:owner:owner-1",
        route: "ai/owner-daily",
        limit: 400,
        windowMs: 24 * 60 * 60 * 1000,
        failClosed: true,
      },
      expect.objectContaining({ userId: "ai:owner:owner-2", limit: 400 }),
    ]);
  });

  it("refuses once an owner's budget is spent, even in a workspace with calls left", async () => {
    memberFindManyMock.mockResolvedValue([{ userId: "owner-1", user: { email: "one@example.com", ...ESTABLISHED } }]);
    checkRateLimitMock.mockImplementation(async ({ userId }: { userId: string }) =>
      userId.startsWith("ai:owner:") ? { allowed: false, retryAfterSeconds: 99 } : { allowed: true },
    );

    await expect(checkWorkspaceAiQuota("ws-new")).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 99,
      budget: "owner",
      // R56 pages-a-4 L3: which owner is spent travels with the refusal.
      spentOwner: { userId: "owner-1", name: null, email: "one@example.com", ownerUserIds: ["owner-1"] },
    });
  });

  it("does not count an owner when the workspace's own budget refuses as it is spent", async () => {
    memberFindManyMock.mockResolvedValue([{ userId: "owner-1", user: { email: "one@example.com", ...ESTABLISHED } }]);
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 5 });
    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 5,
      budget: "workspace",
    });
    expect(checkRateLimitMock).toHaveBeenCalledTimes(1);
  });

  // R6-security L3: every budget is read before any is spent, so a refused
  // call spends none of them.
  describe("reads every budget before spending any", () => {
    const DAY = 24 * 60 * 60 * 1000;
    const NOW = new Date("2026-11-14T15:00:00.000Z");
    const bucket = Math.floor(NOW.getTime() / DAY);
    const workspaceKey = `ai:workspace:ws-1:ai/workspace-daily:${bucket}`;
    const ownerKey = (id: string) => `ai:owner:${id}:ai/owner-daily:${bucket}`;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(NOW);
      memberFindManyMock.mockResolvedValue([
        { userId: "owner-1", user: { email: "one@example.com", ...ESTABLISHED } },
        { userId: "owner-2", user: { email: "two@example.com", ...ESTABLISHED } },
      ]);
      checkRateLimitMock.mockResolvedValue({ allowed: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("reads the counters of the workspace and of each owner, by the limiter's own keys", async () => {
      await checkWorkspaceAiQuota("ws-1");
      expect(entryFindManyMock).toHaveBeenCalledWith({
        where: { key: { in: [workspaceKey, ownerKey("owner-1"), ownerKey("owner-2")] } },
        select: { key: true, count: true },
      });
    });

    it("a spent owner budget refuses before the workspace's or the other owner's is spent, and says it is the owner's", async () => {
      entryFindManyMock.mockResolvedValue([
        { key: workspaceKey, count: 10 },
        { key: ownerKey("owner-2"), count: 400 },
      ]);
      const quota = await checkWorkspaceAiQuota("ws-1");
      expect(quota).toEqual({
        allowed: false,
        retryAfterSeconds: Math.ceil(((bucket + 1) * DAY - NOW.getTime()) / 1000),
        budget: "owner",
        // R56 pages-a-4 L3: the owner whose counter is spent, not the first owner.
        spentOwner: { userId: "owner-2", name: null, email: "two@example.com", ownerUserIds: ["owner-1", "owner-2"] },
      });
      expect(checkRateLimitMock).not.toHaveBeenCalled();
    });

    it("a spent workspace budget refuses before any owner's is spent", async () => {
      entryFindManyMock.mockResolvedValue([{ key: workspaceKey, count: 200 }]);
      expect((await checkWorkspaceAiQuota("ws-1")).budget).toBe("workspace");
      expect(checkRateLimitMock).not.toHaveBeenCalled();
    });

    it("below every budget, spends each one", async () => {
      entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-1"), count: 399 }]);
      await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });
      expect(checkRateLimitMock).toHaveBeenCalledTimes(3);
    });

    it("when the counters cannot be read, spending (which fails closed) still decides", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      entryFindManyMock.mockRejectedValue(new Error("db down"));
      checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 60 });
      expect(await checkWorkspaceAiQuota("ws-1")).toEqual({ allowed: false, retryAfterSeconds: 60, budget: "workspace" });
    });
  });

  it("never limits the operator's workspaces by the owner budget", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    checkRateLimitMock.mockResolvedValue({ allowed: true });
    memberFindManyMock.mockResolvedValue([
      { userId: "ops-1", user: { email: "ops@example.com", emailVerifiedAt: new Date("2026-10-01T00:00:00Z") } },
    ]);

    await checkWorkspaceAiQuota("ws-ops");
    expect(checkRateLimitMock.mock.calls.map(([opts]) => opts.userId)).toEqual(["ai:workspace:ws-ops"]);
  });

  it("an owner lookup that fails leaves the workspace's own budget in charge", async () => {
    // The workspace check above reads the same database and fails closed, so
    // spend stays bounded per workspace.
    vi.spyOn(console, "error").mockImplementation(() => {});
    checkRateLimitMock.mockResolvedValue({ allowed: true });
    memberFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });
  });
});

describe("aiWorkspaceLimitResponse", () => {
  it("is a 429 with the code, the budget, the message, retryAfterSeconds and a Retry-After header", async () => {
    const response = aiWorkspaceLimitResponse(777);

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("777");
    await expect(response.json()).resolves.toEqual({
      code: "AI_WORKSPACE_DAILY_LIMIT",
      budget: "workspace",
      error: "This workspace has reached today's AI limit. It resets in 13 minutes.",
      retryAfterSeconds: 777,
    });
  });

  // R6-security L3: the sentence names the budget that is spent.
  it("names the owner's budget when that is the one spent", async () => {
    const response = aiWorkspaceLimitResponse(60, "owner");
    expect(response.status).toBe(429);
    await expect(response.json()).resolves.toEqual({
      code: "AI_WORKSPACE_DAILY_LIMIT",
      budget: "owner",
      error:
        "This workspace's owner has reached today's AI limit across all the workspaces they own. It resets in a minute.",
      retryAfterSeconds: 60,
    });
  });

  // R45 pages-a L4: the budgets reset at midnight UTC, not at the reader's
  // "tomorrow", so the sentence names the real wait, rounded up.
  describe("the wait, from the refusal at the time it is made", () => {
    const DAY = 24 * 60 * 60 * 1000;
    afterEach(() => {
      vi.useRealTimers();
    });

    it.each([
      ["02:30 UTC", "2026-11-14T02:30:00.000Z", "workspace", "This workspace has reached today's AI limit. It resets in 22 hours."],
      [
        "15:00 UTC",
        "2026-11-14T15:00:00.000Z",
        "owner",
        "This workspace's owner has reached today's AI limit across all the workspaces they own. It resets in 9 hours.",
      ],
    ] as const)("at %s", async (_label, at, budget, sentence) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(at));
      const bucket = Math.floor(Date.now() / DAY);
      memberFindManyMock.mockResolvedValue([{ userId: "owner-1", user: { email: "one@example.com", ...ESTABLISHED } }]);
      entryFindManyMock.mockResolvedValue([
        budget === "owner"
          ? { key: `ai:owner:owner-1:ai/owner-daily:${bucket}`, count: 400 }
          : { key: `ai:workspace:ws-1:ai/workspace-daily:${bucket}`, count: 200 },
      ]);
      const quota = await checkWorkspaceAiQuota("ws-1");
      const body = await aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget).json();
      expect(body).toMatchObject({ budget, error: sentence });
    });

    it.each([
      [3600, "It resets in 1 hour."],
      [3601, "It resets in 2 hours."],
      [3599, "It resets in 1 hour."],
      [3540, "It resets in 59 minutes."],
      [1, "It resets in a minute."],
      [undefined, "It resets at midnight UTC."],
    ] as const)("%s seconds: %s", async (seconds, wait) => {
      const body = await aiWorkspaceLimitResponse(seconds).json();
      expect(body.error).toBe(`This workspace has reached today's AI limit. ${wait}`);
    });
  });
});

// R56 pages-a-4 L3: in a co-owned workspace the sentence says which owner's
// budget is spent, as the per-person post limit does (R7 point 6, R8-pages L3).
describe("aiWorkspaceLimitResponse: which owner is spent", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = new Date("2026-11-14T15:00:00.000Z");
  const bucket = Math.floor(NOW.getTime() / DAY);
  const ownerKey = (id: string) => `ai:owner:${id}:ai/owner-daily:${bucket}`;
  const ANA = { userId: "owner-a", user: { email: "ana@example.com", ...ESTABLISHED, name: "Ana Diaz" } };
  const BEN = { userId: "owner-b", user: { email: "ben@example.com", ...ESTABLISHED, name: null } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    checkRateLimitMock.mockResolvedValue({ allowed: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function refusalFor(owners: unknown[], spentId: string, readerUserId: string) {
    memberFindManyMock.mockResolvedValue(owners);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey(spentId), count: AI_LIMITS.ownerDailyCalls }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    const response = aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, readerUserId);
    return { status: response.status, body: await response.json() };
  }

  it("the reader is the spent owner: 'You have reached'", async () => {
    const { status, body } = await refusalFor([ANA, BEN], "owner-a", "owner-a");
    expect(status).toBe(429);
    expect(body).toMatchObject({
      code: "AI_WORKSPACE_DAILY_LIMIT",
      budget: "owner",
      error: "You have reached today's AI limit across the workspaces you own. It resets in 9 hours.",
    });
  });

  it("the reader is a single owner who is spent: 'You have reached' too", async () => {
    const { body } = await refusalFor([ANA], "owner-a", "owner-a");
    expect(body.error).toBe("You have reached today's AI limit across the workspaces you own. It resets in 9 hours.");
  });

  it("a co-owner is spent: names them to the other owner", async () => {
    const { status, body } = await refusalFor([ANA, BEN], "owner-a", "owner-b");
    expect(status).toBe(429);
    expect(body).toMatchObject({
      code: "AI_WORKSPACE_DAILY_LIMIT",
      budget: "owner",
      error:
        "Ana Diaz, an owner of this workspace, has reached today's AI limit across the workspaces they own. It resets in 9 hours.",
    });
  });

  it("a co-owner with no name: the other owner reads their address, a member only the part before the @", async () => {
    expect((await refusalFor([ANA, BEN], "owner-b", "owner-a")).body.error).toBe(
      "ben@example.com, an owner of this workspace, has reached today's AI limit across the workspaces they own. It resets in 9 hours.",
    );
    expect((await refusalFor([ANA, BEN], "owner-b", "member-1")).body.error).toBe(
      "ben, an owner of this workspace, has reached today's AI limit across the workspaces they own. It resets in 9 hours.",
    );
  });

  it("a single owner, as a member sees it: as before", async () => {
    const { body } = await refusalFor([ANA], "owner-a", "member-1");
    expect(body.error).toBe(
      "This workspace's owner has reached today's AI limit across all the workspaces they own. It resets in 9 hours.",
    );
  });

  it("the workspace-wide limit's sentence is unchanged, whoever reads it", async () => {
    memberFindManyMock.mockResolvedValue([ANA, BEN]);
    entryFindManyMock.mockResolvedValue([{ key: `ai:workspace:ws-1:ai/workspace-daily:${bucket}`, count: 200 }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(quota.spentOwner).toBeUndefined();
    for (const reader of ["owner-a", "member-1"]) {
      const response = aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, reader);
      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({
        code: "AI_WORKSPACE_DAILY_LIMIT",
        budget: "workspace",
        error: "This workspace has reached today's AI limit. It resets in 9 hours.",
        retryAfterSeconds: quota.retryAfterSeconds,
      });
    }
  });

  it("the spent owner found while spending is carried too", async () => {
    memberFindManyMock.mockResolvedValue([ANA, BEN]);
    checkRateLimitMock.mockImplementation(async ({ userId }: { userId: string }) =>
      userId === "ai:owner:owner-b" ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(quota.spentOwner?.userId).toBe("owner-b");
    const body = await aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, "owner-b").json();
    expect(body.error).toBe("You have reached today's AI limit across the workspaces you own. It resets in a minute.");
  });
});

// R85-A: a throwaway account (unconfirmed, or made today) had the full 400 AI
// calls a day of the operator's OpenAI bill. It has 20, and all such accounts
// share 300 a day, as new accounts share a pool of posts.
describe("new accounts' AI allowance", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = new Date("2026-12-04T15:00:00.000Z");
  const bucket = Math.floor(NOW.getTime() / DAY);
  const ownerKey = (id: string) => `ai:owner:${id}:ai/owner-daily:${bucket}`;
  const poolKey = `ai:new-accounts:ai/new-account-pool:${bucket}`;
  const OLD = new Date("2026-10-01T00:00:00Z");
  const UNCONFIRMED = { userId: "owner-u", user: { email: "u@example.com", name: null, emailVerifiedAt: null, createdAt: OLD } };
  const FIRST_DAY = {
    userId: "owner-f",
    user: { email: "f@example.com", name: null, emailVerifiedAt: NOW, createdAt: new Date("2026-12-04T09:00:00Z") },
  };
  const OLD_OWNER = { userId: "owner-o", user: { email: "o@example.com", name: null, ...ESTABLISHED } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    checkRateLimitMock.mockResolvedValue({ allowed: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function sentence(quota: Awaited<ReturnType<typeof checkWorkspaceAiQuota>>, reader: string): Promise<string> {
    const response = aiWorkspaceLimitResponse(quota.retryAfterSeconds, quota.budget, quota.spentOwner, reader);
    expect(response.status).toBe(429);
    return (await response.json()).error;
  }

  it("an unconfirmed account's 21st AI call of the day is refused, and the sentence says to confirm the email", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-u"), count: 20 }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(quota).toMatchObject({ allowed: false, budget: "owner" });
    expect(await sentence(quota, "owner-u")).toBe(
      "You have reached today's AI limit for a new account (20). Confirm your email address to use more AI today. It resets in 9 hours.",
    );
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it("a new account's owner counter is spent at 20", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    await checkWorkspaceAiQuota("ws-1");
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "ai:owner:owner-u", route: "ai/owner-daily", limit: 20, failClosed: true }),
    );
  });

  it("a confirmed account made on an earlier day keeps 400: its 21st call goes", async () => {
    memberFindManyMock.mockResolvedValue([OLD_OWNER]);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-o"), count: 20 }]);
    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });
    expect(checkRateLimitMock.mock.calls.map(([opts]) => [opts.userId, opts.limit])).toEqual([
      ["ai:workspace:ws-1", 200],
      ["ai:owner:owner-o", 400],
    ]);
  });

  it("a confirmed account on its first day (UTC) has 20, and is told when it gets more, not to confirm", async () => {
    memberFindManyMock.mockResolvedValue([FIRST_DAY]);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-f"), count: 20 }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(await sentence(quota, "owner-f")).toBe(
      "You have reached today's AI limit for a new account (20). The full AI limit starts on the account's second day (UTC). It resets in 9 hours.",
    );
  });

  it("a member reads whose limit it is, and what the owner can do", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-u"), count: 20 }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(await sentence(quota, "member-1")).toBe(
      "This workspace's owner has reached today's AI limit for a new account (20). Once they confirm their email address, more AI is available today. It resets in 9 hours.",
    );
  });

  it("a grandfathered (billing-exempt) workspace keeps the full allowance and no new-account pool", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: true });
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    entryFindManyMock.mockResolvedValue([{ key: ownerKey("owner-u"), count: 20 }]);
    await expect(checkWorkspaceAiQuota("ws-1")).resolves.toEqual({ allowed: true });
    expect(checkRateLimitMock.mock.calls.map(([opts]) => [opts.userId, opts.limit])).toEqual([
      ["ai:workspace:ws-1", 200],
      ["ai:owner:owner-u", 400],
    ]);
  });

  it("an operator-owned workspace is unaffected: no owner budget, no pool", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    memberFindManyMock.mockResolvedValue([
      { userId: "ops-1", user: { email: "ops@example.com", name: null, emailVerifiedAt: NOW, createdAt: NOW } },
      UNCONFIRMED,
    ]);
    await checkWorkspaceAiQuota("ws-ops");
    expect(checkRateLimitMock.mock.calls.map(([opts]) => opts.userId)).toEqual(["ai:workspace:ws-ops"]);
  });

  it("a workspace all of whose owners are new also counts in the pool of 300 a day for new accounts", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED, FIRST_DAY]);
    await checkWorkspaceAiQuota("ws-1");
    expect(checkRateLimitMock).toHaveBeenCalledWith({
      userId: "ai:new-accounts",
      route: "ai/new-account-pool",
      limit: 300,
      windowMs: DAY,
      failClosed: true,
    });
  });

  it("a workspace with an established owner draws on no pool, but its new owner still has 20", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED, OLD_OWNER]);
    await checkWorkspaceAiQuota("ws-1");
    expect(checkRateLimitMock.mock.calls.map(([opts]) => [opts.userId, opts.limit])).toEqual([
      ["ai:workspace:ws-1", 200],
      ["ai:owner:owner-u", 20],
      ["ai:owner:owner-o", 400],
    ]);
  });

  it("the spent pool refuses with the same step, and tells the operator", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    entryFindManyMock.mockResolvedValue([{ key: poolKey, count: 300 }]);
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(quota).toMatchObject({ allowed: false, budget: "new-accounts" });
    expect(await sentence(quota, "owner-u")).toBe(
      "Vibe Socials has reached today's AI limit shared by accounts made today (UTC) or with an unconfirmed email address. Confirm your email address to use more AI today. It resets in 9 hours.",
    );
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    expect(notifyOperatorMock).toHaveBeenCalledWith("ai-new-pool", expect.any(String), expect.any(Array));
    expect(JSON.stringify(notifyOperatorMock.mock.calls)).not.toContain("@example.com");
  });

  it("the pool found spent while spending refuses and tells the operator too", async () => {
    memberFindManyMock.mockResolvedValue([UNCONFIRMED]);
    checkRateLimitMock.mockImplementation(async ({ userId }: { userId: string }) =>
      userId === "ai:new-accounts" ? { allowed: false, retryAfterSeconds: 60 } : { allowed: true },
    );
    const quota = await checkWorkspaceAiQuota("ws-1");
    expect(quota).toMatchObject({ allowed: false, budget: "new-accounts" });
    expect(notifyOperatorMock).toHaveBeenCalledWith("ai-new-pool", expect.any(String), expect.any(Array));
  });
});

describe("isAiTimeoutError / aiTimeoutResponse", () => {
  it("recognises AbortSignal.timeout and manual aborts, and nothing else", () => {
    expect(isAiTimeoutError(new DOMException("timed out", "TimeoutError"))).toBe(true);
    expect(isAiTimeoutError(new DOMException("aborted", "AbortError"))).toBe(true);
    expect(isAiTimeoutError(new Error("boom"))).toBe(false);
    expect(isAiTimeoutError(new TypeError("fetch failed"))).toBe(false);
    expect(isAiTimeoutError("TimeoutError")).toBe(false);
    expect(isAiTimeoutError(null)).toBe(false);
  });

  it("answers 504 AI_TIMEOUT", async () => {
    const response = aiTimeoutResponse();

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toEqual({
      error: "The AI service took too long. Try again.",
      code: "AI_TIMEOUT",
    });
  });
});
