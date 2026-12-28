import type { User, Workspace, WorkspaceMember, WorkspaceRole } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

// vi.mock + vi.hoisted are hoisted above imports by vitest (mirrors
// settings/route.test.ts / posting.test.ts). workspace.ts imports `@/lib/db`
// (a real `new PrismaClient()`), `@/lib/auth` (next-auth session lookup), and
// `next/headers` (request-scoped cookies) at module scope, so all three must
// be mocked before workspace.ts is imported below.
const {
  findFirstMock,
  findManyMock,
  findUniqueUserMock,
  countMock,
  workspaceCreateMock,
  workspaceMemberCreateMock,
  executeRawMock,
  getCurrentUserMock,
  cookiesGetMock,
  cookiesMock,
} = vi.hoisted(() => ({
  findFirstMock: vi.fn(),
  findManyMock: vi.fn(),
  findUniqueUserMock: vi.fn(),
  countMock: vi.fn(),
  workspaceCreateMock: vi.fn(),
  workspaceMemberCreateMock: vi.fn(),
  executeRawMock: vi.fn(),
  getCurrentUserMock: vi.fn(),
  cookiesGetMock: vi.fn(),
  cookiesMock: vi.fn(),
}));

vi.mock("@/lib/db", () => {
  // $transaction's mock replays the callback against this same object, so
  // `tx.<model>.<op>` inside a transaction resolves to these same mocks
  // (mirrors posting.test.ts's $transaction mock). `$executeRaw` receives the
  // per-user pg_advisory_xact_lock the provisioning core takes (review fix
  // round 1 — TOCTOU double-provision guard).
  const prisma: Record<string, unknown> = {
    $executeRaw: executeRawMock,
    user: { findUnique: findUniqueUserMock },
    workspace: { create: workspaceCreateMock },
    workspaceMember: {
      findFirst: findFirstMock,
      findMany: findManyMock,
      count: countMock,
      create: workspaceMemberCreateMock,
    },
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/auth", () => ({
  getCurrentUser: getCurrentUserMock,
}));

vi.mock("next/headers", () => ({
  cookies: cookiesMock,
}));

import { NextResponse } from "next/server";

import {
  ACTIVE_WORKSPACE_COOKIE,
  getWorkspaceContext,
  getWorkspaceMemberCount,
  isWorkspaceOwner,
  provisionPersonalWorkspace,
  requireOwnerContext,
  requireOwnerContextForOAuthStart,
  resolveActiveMembershipId,
  resolveWorkspaceForUser,
  WorkspaceForbiddenError,
} from "./workspace";

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: "user-1",
    email: "user@example.com",
    name: "Klaus",
    passwordHash: null,
    emailVerifiedAt: null,
    trialStartedAt: null,
    googleLinkedAt: null,
    timeZone: null,
    notifyOnPostComplete: true,
    notifyDailyDigest: true,
    notifyNewReviews: true,
    notifyMonthlyReport: true,
    notifyMondayEmail: true,
    sessionVersion: 0,
    createdAt: new Date("2020-01-01T00:00:00Z"),
    updatedAt: new Date("2020-01-01T00:00:00Z"),
    ...overrides,
  };
}

function makeMembership(
  overrides: Partial<WorkspaceMember & { workspace: Workspace }> = {},
): WorkspaceMember & { workspace: Workspace } {
  const workspaceId = overrides.workspaceId ?? "workspace-1";
  return {
    id: `member-${workspaceId}`,
    workspaceId,
    userId: "user-1",
    role: "member",
    createdAt: new Date("2020-01-01T00:00:00Z"),
    workspace: {
      id: workspaceId,
      name: "Test workspace",
      companyWebsite: null,
      defaultHashtags: null,
      requireApproval: false,
      googleButtonType: "BOOK",
      googleButtonUrl: "https://example.com/book",
      youtubePrivacyDefault: "unlisted",
      businessFacts: "We fix leaks in Boise.",
      brandVoice: "Friendly and short.",
      brandVoiceExamples: "Waves are up",
      trackWebsiteLinks: true,
      websiteLine: "Más información en",
      limitPostsPerDay: null,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: null,
      pausedAt: null,
      pausedReason: null,
      postingSlots: null,
      logoUrl: null,
      monthlyReportSentFor: null,
      plan: null,
      planStatus: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      billingExempt: false,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      trialReminderSentAt: null,
      trialEndedEmailSentAt: null,
      planEndsAt: null,
      planPaidAt: null,
      billingUserId: null,
      autoFillEnabledAt: null,
      autoFillUserId: null,
      autoFillTimeZone: null,
      autoFillPlatforms: [],
      autoFillIncludeChildren: false,
      autoFillPicturePosts: false,
      brandColor: null,
      createdAt: new Date("2020-01-01T00:00:00Z"),
      updatedAt: new Date("2020-01-01T00:00:00Z"),
    },
    ...overrides,
  };
}

beforeEach(() => {
  findFirstMock.mockReset();
  findManyMock.mockReset();
  findUniqueUserMock.mockReset();
  countMock.mockReset();
  workspaceCreateMock.mockReset();
  workspaceMemberCreateMock.mockReset();
  executeRawMock.mockReset();
  getCurrentUserMock.mockReset();
  cookiesGetMock.mockReset();
  cookiesMock.mockReset();

  cookiesGetMock.mockReturnValue(undefined);
  cookiesMock.mockResolvedValue({ get: cookiesGetMock });
});

describe("resolveActiveMembershipId (pure)", () => {
  type Membership = { workspaceId: string; role: WorkspaceRole; createdAt: Date };

  const owned: Membership = {
    workspaceId: "ws-owned",
    role: "owner",
    createdAt: new Date("2020-01-02T00:00:00Z"),
  };
  const olderOwned: Membership = {
    workspaceId: "ws-older-owned",
    role: "owner",
    createdAt: new Date("2020-01-01T00:00:00Z"),
  };
  const member: Membership = {
    workspaceId: "ws-member",
    role: "member",
    createdAt: new Date("2019-01-01T00:00:00Z"),
  };

  it("returns null for an empty membership list", () => {
    expect(resolveActiveMembershipId([], "anything")).toBeNull();
    expect(resolveActiveMembershipId([], undefined)).toBeNull();
  });

  it("returns the cookie's workspace when it matches a membership", () => {
    expect(resolveActiveMembershipId([olderOwned, owned, member], "ws-member")).toBe(
      "ws-member",
    );
  });

  it("falls back to the oldest OWNED membership when the cookie matches nothing", () => {
    expect(
      resolveActiveMembershipId([owned, olderOwned, member], "no-such-workspace"),
    ).toBe("ws-older-owned");
  });

  it("falls back to the oldest OWNED membership when the cookie is absent", () => {
    expect(resolveActiveMembershipId([owned, olderOwned, member], undefined)).toBe(
      "ws-older-owned",
    );
  });

  // Multi-owner (Task D1): a member promoted to co-own a SHARED workspace now
  // holds two OWNED memberships. The default-workspace tie-break is still
  // "oldest owned", so a user's older personal workspace stays their default
  // even after they're promoted to own a newer shared one — promotion doesn't
  // hijack which workspace resolves on login.
  it("keeps the older personal owned workspace as the default over a newer shared one the user was promoted to own", () => {
    const personalOwned: Membership = {
      workspaceId: "ws-personal",
      role: "owner",
      createdAt: new Date("2020-01-01T00:00:00Z"),
    };
    const promotedSharedOwned: Membership = {
      workspaceId: "ws-shared",
      role: "owner",
      createdAt: new Date("2020-06-01T00:00:00Z"),
    };

    expect(resolveActiveMembershipId([promotedSharedOwned, personalOwned], undefined)).toBe(
      "ws-personal",
    );
    // The cookie hint still wins when it points at the shared workspace.
    expect(resolveActiveMembershipId([promotedSharedOwned, personalOwned], "ws-shared")).toBe(
      "ws-shared",
    );
  });

  it("falls back to the oldest membership of any role when none is owned", () => {
    const memberA: Membership = {
      workspaceId: "ws-a",
      role: "member",
      createdAt: new Date("2020-01-05T00:00:00Z"),
    };
    const memberB: Membership = {
      workspaceId: "ws-b",
      role: "member",
      createdAt: new Date("2020-01-03T00:00:00Z"),
    };
    expect(resolveActiveMembershipId([memberA, memberB], undefined)).toBe("ws-b");
    expect(resolveActiveMembershipId([memberA, memberB], "no-such-workspace")).toBe("ws-b");
  });
});

describe("provisionPersonalWorkspace", () => {
  function makeTx() {
    return {
      workspace: { create: workspaceCreateMock },
      workspaceMember: { create: workspaceMemberCreateMock },
    };
  }

  it(`names the workspace "{name}'s workspace" when the user has a name`, async () => {
    workspaceCreateMock.mockResolvedValue({ id: "ws-1" });
    workspaceMemberCreateMock.mockResolvedValue({});

    await provisionPersonalWorkspace(
      makeTx(),
      makeUser({ name: "Klaus", email: "klaus@example.com" }),
    );

    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: { name: "Klaus's workspace" },
    });
  });

  it("falls back to the email local-part when the name is an empty string", async () => {
    workspaceCreateMock.mockResolvedValue({ id: "ws-2" });
    workspaceMemberCreateMock.mockResolvedValue({});

    await provisionPersonalWorkspace(
      makeTx(),
      makeUser({ name: "", email: "jane.doe@example.com" }),
    );

    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: { name: "jane.doe's workspace" },
    });
  });

  it("falls back to the email local-part when the name is null", async () => {
    workspaceCreateMock.mockResolvedValue({ id: "ws-3" });
    workspaceMemberCreateMock.mockResolvedValue({});

    await provisionPersonalWorkspace(
      makeTx(),
      makeUser({ name: null, email: "noname@example.com" }),
    );

    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: { name: "noname's workspace" },
    });
  });

  // R70 publishing-flow/new-customer second reader: an email's local part can be
  // 64 characters and a Google name has no cap, while every rename refuses a
  // name over 60. The personal workspace's name fits that cap from the start.
  describe("a long name or email still gives a name within the 60-character cap", () => {
    async function nameFor(user: { name: string | null; email: string }): Promise<string> {
      workspaceCreateMock.mockResolvedValue({ id: "ws-long" });
      workspaceMemberCreateMock.mockResolvedValue({});
      await provisionPersonalWorkspace(makeTx(), makeUser(user));
      const call = workspaceCreateMock.mock.calls.at(-1)?.[0] as { data: { name: string } };
      return call.data.name;
    }

    it("a 64-character local part is cut to fit", async () => {
      const local = "a".repeat(64);
      const name = await nameFor({ name: null, email: `${local}@example.com` });
      expect(name).toBe(`${"a".repeat(48)}'s workspace`);
      expect(name.length).toBeLessThanOrEqual(60);
    });

    it("a long name with spaces is cut at its last whole word", async () => {
      const name = await nameFor({
        name: "Maria Fernanda de los Santos Rodriguez Gutierrez Montoya",
        email: "maria@example.com",
      });
      // The first 48 characters end exactly after "Gutierrez", so that word stays.
      expect(name).toBe("Maria Fernanda de los Santos Rodriguez Gutierrez's workspace");
      expect(name.length).toBeLessThanOrEqual(60);
    });

    it("a cut that would end inside a word drops that word", async () => {
      const name = await nameFor({
        name: "Maria Fernanda de los Santos Rodriguez Valenzuela Montoya",
        email: "maria@example.com",
      });
      expect(name).toBe("Maria Fernanda de los Santos Rodriguez's workspace");
    });

    it("an emoji at the cut is dropped whole, never split", async () => {
      const name = await nameFor({ name: `${"a".repeat(47)}😀b`, email: "x@example.com" });
      expect(name).toBe(`${"a".repeat(47)}'s workspace`);
      expect(name).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    });

    it("one character cluster longer than the room: the email's own name is used instead", async () => {
      const name = await nameFor({ name: `e${"́".repeat(60)}`, email: "ann@example.com" });
      expect(name).toBe("ann's workspace");
    });

    it("no usable name or address part: a plain name, never an empty one", async () => {
      const cluster = `e${"́".repeat(60)}`;
      const name = await nameFor({ name: cluster, email: `${cluster}@example.com` });
      expect(name).toBe("My workspace");
    });

    it("a name that already fits is kept as it is", async () => {
      const fits = "b".repeat(48);
      expect(await nameFor({ name: fits, email: "x@example.com" })).toBe(`${fits}'s workspace`);
    });
  });

  it("creates a workspace with name only (brand fields live on Workspace settings)", async () => {
    workspaceCreateMock.mockResolvedValue({ id: "ws-4" });
    workspaceMemberCreateMock.mockResolvedValue({});

    await provisionPersonalWorkspace(makeTx(), makeUser());

    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: { name: "Klaus's workspace" },
    });
  });

  it("creates an owner membership linking the user to the new workspace", async () => {
    workspaceCreateMock.mockResolvedValue({ id: "ws-5" });
    workspaceMemberCreateMock.mockResolvedValue({});

    const result = await provisionPersonalWorkspace(makeTx(), makeUser({ id: "user-9" }));

    expect(workspaceMemberCreateMock).toHaveBeenCalledWith({
      data: { workspaceId: "ws-5", userId: "user-9", role: "owner" },
    });
    expect(result).toEqual({ workspaceId: "ws-5" });
  });
});

describe("resolveWorkspaceForUser", () => {
  it("returns the oldest OWNED membership's workspaceId without provisioning", async () => {
    findFirstMock.mockResolvedValue({ workspaceId: "ws-existing" });

    const workspaceId = await resolveWorkspaceForUser("user-1");

    expect(workspaceId).toBe("ws-existing");
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { userId: "user-1", role: "owner" },
      orderBy: { createdAt: "asc" },
    });
    expect(workspaceCreateMock).not.toHaveBeenCalled();
  });

  it("takes no advisory lock on the fast path (owned membership already exists)", async () => {
    findFirstMock.mockResolvedValue({ workspaceId: "ws-existing" });

    await resolveWorkspaceForUser("user-1");

    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it("lazily provisions a personal workspace when the user owns none yet", async () => {
    findFirstMock.mockResolvedValue(null);
    findUniqueUserMock.mockResolvedValue(makeUser({ id: "user-2", name: "New Guy" }));
    workspaceCreateMock.mockResolvedValue({ id: "ws-new" });
    workspaceMemberCreateMock.mockResolvedValue({});

    const workspaceId = await resolveWorkspaceForUser("user-2");

    expect(workspaceId).toBe("ws-new");
    expect(workspaceCreateMock).toHaveBeenCalledWith({
      data: { name: "New Guy's workspace" },
    });
    expect(workspaceMemberCreateMock).toHaveBeenCalledWith({
      data: { workspaceId: "ws-new", userId: "user-2", role: "owner" },
    });
    // Review fix round 1: provisioning happens strictly AFTER the per-user
    // advisory lock is taken.
    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(executeRawMock.mock.invocationCallOrder[0]).toBeLessThan(
      workspaceCreateMock.mock.invocationCallOrder[0],
    );
  });

  it("throws when the user no longer exists", async () => {
    findFirstMock.mockResolvedValue(null);
    findUniqueUserMock.mockResolvedValue(null);

    await expect(resolveWorkspaceForUser("ghost")).rejects.toThrow(/ghost/);
    expect(workspaceCreateMock).not.toHaveBeenCalled();
  });

  // Review fix round 1 (TOCTOU): two concurrent first-touch requests for a
  // zero-membership user must not BOTH provision. The provisioning core takes
  // a per-user pg_advisory_xact_lock and re-checks membership INSIDE the lock,
  // so the race loser adopts the winner's workspace instead of creating a
  // second one.
  describe("concurrent first-touch (advisory-locked re-check)", () => {
    it("returns the racing winner's workspace from the in-lock re-check without provisioning", async () => {
      // Fast path (call 1) misses; by the time the lock is held, a concurrent
      // request has provisioned — the in-lock re-check (call 2) finds it.
      findFirstMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ workspaceId: "ws-race-winner" });

      const workspaceId = await resolveWorkspaceForUser("user-1");

      expect(workspaceId).toBe("ws-race-winner");
      expect(findFirstMock).toHaveBeenCalledTimes(2);
      expect(workspaceCreateMock).not.toHaveBeenCalled();
      expect(workspaceMemberCreateMock).not.toHaveBeenCalled();
      // The winner's row satisfies the lookup — no need to reload the user.
      expect(findUniqueUserMock).not.toHaveBeenCalled();
    });

    it("issues the per-user advisory lock BEFORE the in-lock re-check", async () => {
      findFirstMock
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ workspaceId: "ws-race-winner" });

      await resolveWorkspaceForUser("user-1");

      expect(executeRawMock).toHaveBeenCalledTimes(1);
      // $executeRaw is a tagged-template call: (TemplateStringsArray, ...values).
      // The SQL must be the xact-scoped advisory lock, keyed per user.
      const [strings, lockKey] = executeRawMock.mock.calls[0] as [
        readonly string[],
        string,
      ];
      expect(strings.join("?")).toContain("pg_advisory_xact_lock(hashtext(");
      expect(lockKey).toBe("ws-provision:user-1");
      // Order: fast-path lookup -> advisory lock -> in-lock re-check.
      const lockOrder = executeRawMock.mock.invocationCallOrder[0];
      expect(lockOrder).toBeGreaterThan(findFirstMock.mock.invocationCallOrder[0]);
      expect(lockOrder).toBeLessThan(findFirstMock.mock.invocationCallOrder[1]);
    });
  });
});

describe("getWorkspaceContext for an operator (2026-11-10)", () => {
  it("gives an operator nothing in a workspace they are not a member of", async () => {
    process.env.ADMIN_EMAILS = "ops@example.com";
    try {
      getCurrentUserMock.mockResolvedValue(
        makeUser({ email: "ops@example.com", emailVerifiedAt: new Date("2026-11-01T00:00:00Z") }),
      );
      findManyMock.mockResolvedValue([makeMembership({ workspaceId: "ws-own", role: "owner" })]);
      // The operator points the active-workspace cookie at a customer's workspace.
      cookiesGetMock.mockReturnValue({ value: "ws-customer" });

      const context = await getWorkspaceContext();

      // Memberships are still the only source: the customer's workspace is never resolved.
      expect(findManyMock).toHaveBeenCalledWith({ where: { userId: "user-1" }, include: { workspace: true } });
      expect(context?.workspace.id).toBe("ws-own");
    } finally {
      delete process.env.ADMIN_EMAILS;
    }
  });
});

describe("getWorkspaceContext", () => {
  it("carries the pause fields of the active workspace, read fresh on every call", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    const pausedAt = new Date("2026-11-10T08:00:00Z");
    const paused = makeMembership({ role: "owner" });
    paused.workspace = { ...paused.workspace, pausedAt, pausedReason: "Unpaid invoice." };
    findManyMock.mockResolvedValueOnce([paused]).mockResolvedValueOnce([makeMembership({ role: "owner" })]);

    const first = await getWorkspaceContext();
    expect(first?.workspace.pausedAt).toEqual(pausedAt);
    expect(first?.workspace.pausedReason).toBe("Unpaid invoice.");

    const second = await getWorkspaceContext();
    expect(second?.workspace.pausedAt).toBeNull();
    expect(second?.workspace.pausedReason).toBeNull();
  });

  it("returns null when unauthenticated, without touching workspace data", async () => {
    getCurrentUserMock.mockResolvedValue(null);

    expect(await getWorkspaceContext()).toBeNull();
    expect(findManyMock).not.toHaveBeenCalled();
  });

  it("returns the active workspace context for an authenticated owner", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    const context = await getWorkspaceContext();

    expect(context).toEqual({
      user: makeUser(),
      workspace: {
        id: "workspace-1",
        name: "Test workspace",
        companyWebsite: null,
        defaultHashtags: null,
        // Approval workflow: projected so POST /api/posts can decide whether
        // to hold a member's post.
        requireApproval: false,
        // 2026-11-10: the default Google button, for Settings and Create.
        googleButtonType: "BOOK",
        googleButtonUrl: "https://example.com/book",
        // 2026-11-30: what Create and Add many start a YouTube post on.
        youtubePrivacyDefault: "unlisted",
        // Brand voice: the AI routes read it from the caller's own workspace.
        businessFacts: "We fix leaks in Boise.",
        brandVoice: "Friendly and short.",
        brandVoiceExamples: "Waves are up",
        // Tracking tags: the Create and Queue footers read it with the website.
        trackWebsiteLinks: true,
        // R96-L: the text before the website in the footer, for Settings and the previews.
        websiteLine: "Más información en",
        // Pause (2026-11-10): the routes' block check and the banner read these.
        pausedAt: null,
        pausedReason: null,
      },
      role: "owner",
    });
    // 2026-11-01 scale audit (W3): the member count is no longer part of the
    // context (only GET /api/posts needs it — see getWorkspaceMemberCount), so
    // building the context never counts members.
    expect(context).not.toHaveProperty("memberCount");
    expect(countMock).not.toHaveBeenCalled();
  });

  it("self-heals by provisioning a personal workspace when the user has zero memberships", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser({ id: "user-heal" }));
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        makeMembership({ userId: "user-heal", role: "owner", workspaceId: "ws-healed" }),
      ]);
    // The shared provisioning core (review fix round 1): fast-path owned
    // lookup + in-lock re-check both miss, then the user row is reloaded
    // inside the lock for the workspace name rule.
    findFirstMock.mockResolvedValue(null);
    findUniqueUserMock.mockResolvedValue(makeUser({ id: "user-heal" }));
    workspaceCreateMock.mockResolvedValue({ id: "ws-healed" });
    workspaceMemberCreateMock.mockResolvedValue({});

    const context = await getWorkspaceContext();

    expect(workspaceCreateMock).toHaveBeenCalledTimes(1);
    expect(workspaceMemberCreateMock).toHaveBeenCalledWith({
      data: { workspaceId: "ws-healed", userId: "user-heal", role: "owner" },
    });
    expect(context?.workspace.id).toBe("ws-healed");
    expect(findManyMock).toHaveBeenCalledTimes(2);
    // Self-heal rides the same advisory-locked core as resolveWorkspaceForUser.
    expect(executeRawMock).toHaveBeenCalledTimes(1);
  });

  it("self-heal adopts a concurrently provisioned workspace instead of double-provisioning", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser({ id: "user-heal" }));
    findManyMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        makeMembership({ userId: "user-heal", role: "owner", workspaceId: "ws-won" }),
      ]);
    // Fast path misses; the in-lock re-check finds the racing winner's row.
    findFirstMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ workspaceId: "ws-won" });

    const context = await getWorkspaceContext();

    expect(workspaceCreateMock).not.toHaveBeenCalled();
    expect(workspaceMemberCreateMock).not.toHaveBeenCalled();
    expect(context?.workspace.id).toBe("ws-won");
  });

  it("honors the active-workspace cookie when it matches a membership", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({
        workspaceId: "ws-personal",
        role: "owner",
        createdAt: new Date("2020-01-01T00:00:00Z"),
      }),
      makeMembership({
        workspaceId: "ws-invited",
        role: "member",
        createdAt: new Date("2020-06-01T00:00:00Z"),
      }),
    ]);
    cookiesGetMock.mockReturnValue({ value: "ws-invited" });

    const context = await getWorkspaceContext();

    expect(context?.workspace.id).toBe("ws-invited");
    expect(context?.role).toBe("member");
    expect(cookiesGetMock).toHaveBeenCalledWith(ACTIVE_WORKSPACE_COOKIE);
  });

  it("falls back to the personal workspace when the cookie names a foreign/invalid workspace", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({
        workspaceId: "ws-personal",
        role: "owner",
        createdAt: new Date("2020-01-01T00:00:00Z"),
      }),
    ]);
    cookiesGetMock.mockReturnValue({ value: "ws-not-a-member-of" });

    const context = await getWorkspaceContext();

    expect(context?.workspace.id).toBe("ws-personal");
    // R88-N: the cookie's workspace is no longer this person's (removed, or
    // the workspace deleted): recorded, so a page drawn for it hears the truth.
    expect(context?.noLongerMemberOf).toBe("ws-not-a-member-of");
  });

  it("records no lost workspace without a cookie, or when the cookie's workspace is still theirs", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({ workspaceId: "ws-personal", role: "owner", createdAt: new Date("2020-01-01T00:00:00Z") }),
      makeMembership({ workspaceId: "ws-invited", role: "member", createdAt: new Date("2020-06-01T00:00:00Z") }),
    ]);

    const noCookie = await getWorkspaceContext();
    expect(noCookie?.workspace.id).toBe("ws-personal");
    expect(noCookie).not.toHaveProperty("noLongerMemberOf");

    cookiesGetMock.mockReturnValue({ value: "ws-invited" });
    expect(await getWorkspaceContext()).not.toHaveProperty("noLongerMemberOf");
  });

  it("throws WorkspaceForbiddenError when requireRole: owner isn't met, without querying further", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "member" })]);

    await expect(getWorkspaceContext({ requireRole: "owner" })).rejects.toBeInstanceOf(
      WorkspaceForbiddenError,
    );
    expect(countMock).not.toHaveBeenCalled();
  });

  it("does not throw when requireRole: owner IS met", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    await expect(getWorkspaceContext({ requireRole: "owner" })).resolves.not.toBeNull();
  });

  it("issues no workspaceMember.count at all, on any path (2026-11-01 scale audit, W3)", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    await getWorkspaceContext();
    await getWorkspaceContext({ requireRole: "owner" });

    expect(countMock).not.toHaveBeenCalled();
  });
});

// 2026-11-01 scale audit (W3): the member count used to ride along on every
// getWorkspaceContext() call although only GET /api/posts reads it (the
// createdBy attribution gate). It is now an explicit, on-demand query.
describe("getWorkspaceMemberCount", () => {
  it("counts the members of the given workspace", async () => {
    countMock.mockResolvedValue(3);

    expect(await getWorkspaceMemberCount("ws-1")).toBe(3);
    expect(countMock).toHaveBeenCalledTimes(1);
    expect(countMock).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" } });
  });
});

// Review fix round 1 (Minor 1): the shared owner gate the 4 owner-gated
// routes import — hoisted here from 4 byte-identical per-route copies. The
// route contract it must preserve: 401 { error: "You were signed out. Sign in again." } when
// unauthenticated, 403 { error: "Your role or workspace changed. Reload the page." }
// for a non-owner, the context object for an owner, and anything unexpected
// rethrown (routes let it become a 500 via their own error handling).
describe("requireOwnerContext", () => {
  it("returns a 401 JSON response when unauthenticated", async () => {
    getCurrentUserMock.mockResolvedValue(null);

    const result = await requireOwnerContext();

    expect(result).toBeInstanceOf(NextResponse);
    const response = result as NextResponse;
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "You were signed out. Sign in again." });
  });

  it("returns a 403 JSON response with the shared message for a member", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "member" })]);

    const result = await requireOwnerContext();

    expect(result).toBeInstanceOf(NextResponse);
    const response = result as NextResponse;
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Your role or workspace changed. Reload the page.",
    });
  });

  // R66 pages-a-2 L1: members never see owner controls, so this 403 means the
  // page was drawn for an owner; the sentence says to reload, as the Team reads do.
  it("the error's default sentence is the reload sentence", () => {
    expect(new WorkspaceForbiddenError().message).toBe("Your role or workspace changed. Reload the page.");
  });

  it("returns the workspace context (not a response) for an owner", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    const result = await requireOwnerContext();

    expect(result).not.toBeInstanceOf(NextResponse);
    expect(result).toMatchObject({ role: "owner", workspace: { id: "workspace-1" } });
  });

  it("rethrows unexpected errors instead of mapping them to 403", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockRejectedValue(new Error("db down"));

    await expect(requireOwnerContext()).rejects.toThrow("db down");
  });
});

// Task 6 (design §5): owner gate for the 7 OAuth start routes. Unlike
// requireOwnerContext (a JSON API gate), these are browser redirect
// handlers — unauthenticated must stay whatever the CALLING route already
// does today (it varies per route), so this returns `null` rather than a
// 401 response and lets the caller keep its own pre-existing redirect.
// "Authenticated but not owner" is new territory these routes never had to
// handle before workspaces, so it uniformly redirects to
// `/settings?error=<errorCode>`.
describe("requireOwnerContextForOAuthStart", () => {
  const request = new Request("http://localhost/api/auth/facebook_page/start");

  it("returns null when unauthenticated (caller keeps its own redirect)", async () => {
    getCurrentUserMock.mockResolvedValue(null);

    const result = await requireOwnerContextForOAuthStart(
      request,
      "facebook_page_not_workspace_owner",
    );

    expect(result).toBeNull();
  });

  it("redirects to /settings?error=<errorCode> for a member on their own active workspace", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "member" })]);

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/facebook_page/start?workspaceId=workspace-1"),
      "facebook_page_not_workspace_owner",
    );

    expect(result).toBeInstanceOf(NextResponse);
    const response = result as NextResponse;
    expect(response.status).toBe(307); // NextResponse.redirect default
    expect(response.headers.get("location")).toBe(
      "http://localhost/settings?error=facebook_page_not_workspace_owner",
    );
  });

  it("returns the workspace context (not a response) for an owner whose page was for the active workspace", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/facebook_page/start?workspaceId=workspace-1"),
      "facebook_page_not_workspace_owner",
    );

    expect(result).not.toBeInstanceOf(NextResponse);
    expect(result).toMatchObject({ role: "owner", workspace: { id: "workspace-1" } });
  });

  // F3 (R1 security H1): the active workspace is one cookie for every tab, so
  // a Connect clicked in a tab rendered for another workspace must not sign a
  // state for the active one. Refused before any state exists.
  it.each([
    ["another workspace's id", "?workspaceId=workspace-2"],
    ["no id", ""],
    ["an empty id", "?workspaceId="],
  ])("redirects to /settings?error=<platform>_workspace_changed for %s", async (_label, query) => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ role: "owner" })]);

    const result = await requireOwnerContextForOAuthStart(
      new Request(`http://localhost/api/auth/facebook_page/start${query}`),
      "facebook_page_not_workspace_owner",
    );

    expect(result).toBeInstanceOf(NextResponse);
    const response = result as NextResponse;
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe(
      "http://localhost/settings?error=facebook_page_workspace_changed",
    );
  });

  // R67 new-customer L2: the page's workspace is compared before the role. An
  // owner of A whose other tab switched to B, where they are a member, was
  // told only the owner can connect.
  it("an owner of A whose active workspace is B (a member there) gets workspace_changed, not not_workspace_owner", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({ workspaceId: "workspace-a", role: "owner" }),
      makeMembership({ workspaceId: "workspace-b", role: "member" }),
    ]);
    cookiesGetMock.mockReturnValue({ value: "workspace-b" });

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/x/start?workspaceId=workspace-a"),
      "x_not_workspace_owner",
    );

    expect(result).toBeInstanceOf(NextResponse);
    expect((result as NextResponse).headers.get("location")).toBe("http://localhost/settings?error=x_workspace_changed");
  });

  // R88-N fix round 1: removed from the tab's workspace, so the context fell
  // back to their own: the start says they are no longer a member.
  it("a person removed from the tab's workspace gets workspace_left, not workspace_changed", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([makeMembership({ workspaceId: "workspace-own", role: "owner" })]);
    cookiesGetMock.mockReturnValue({ value: "workspace-gone" });

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/x/start?workspaceId=workspace-gone"),
      "x_not_workspace_owner",
    );

    expect((result as NextResponse).headers.get("location")).toBe("http://localhost/settings?error=x_workspace_left");
  });

  it("the same owner, once B's tab is back on A, connects as before", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({ workspaceId: "workspace-a", role: "owner" }),
      makeMembership({ workspaceId: "workspace-b", role: "member" }),
    ]);
    cookiesGetMock.mockReturnValue({ value: "workspace-a" });

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/x/start?workspaceId=workspace-a"),
      "x_not_workspace_owner",
    );

    expect(result).toMatchObject({ role: "owner", workspace: { id: "workspace-a" } });
  });

  it("a member of B pressing from B's page, with B active, is still not_workspace_owner", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockResolvedValue([
      makeMembership({ workspaceId: "workspace-a", role: "owner" }),
      makeMembership({ workspaceId: "workspace-b", role: "member" }),
    ]);
    cookiesGetMock.mockReturnValue({ value: "workspace-b" });

    const result = await requireOwnerContextForOAuthStart(
      new Request("http://localhost/api/auth/x/start?workspaceId=workspace-b"),
      "x_not_workspace_owner",
    );

    expect((result as NextResponse).headers.get("location")).toBe("http://localhost/settings?error=x_not_workspace_owner");
  });

  it("rethrows unexpected errors instead of mapping them to a redirect", async () => {
    getCurrentUserMock.mockResolvedValue(makeUser());
    findManyMock.mockRejectedValue(new Error("db down"));

    await expect(
      requireOwnerContextForOAuthStart(request, "facebook_page_not_workspace_owner"),
    ).rejects.toThrow("db down");
  });
});

// Task 6 (design §5): OAuth callbacks re-verify the caller is STILL an
// owner of the state's workspaceId before writing a connection — ownership
// could have changed between the redirect to the provider and the return
// trip. Unlike getWorkspaceContext, this checks a SPECIFIC (userId,
// workspaceId) pair from the verified state, not the caller's active
// workspace cookie.
describe("isWorkspaceOwner", () => {
  it("returns true when the membership row exists with role owner", async () => {
    findFirstMock.mockResolvedValue({ workspaceId: "ws-1", userId: "user-1", role: "owner" });

    await expect(isWorkspaceOwner("user-1", "ws-1")).resolves.toBe(true);
    expect(findFirstMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", userId: "user-1", role: "owner" },
    });
  });

  it("returns false when no matching owner membership row exists", async () => {
    findFirstMock.mockResolvedValue(null);

    await expect(isWorkspaceOwner("user-1", "ws-1")).resolves.toBe(false);
  });
});
