import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  workspaceFindMany: vi.fn(),
  workspaceFindUnique: vi.fn(),
  memberGroupBy: vi.fn(),
  connectionGroupBy: vi.fn(),
  postJobFindMany: vi.fn(),
  queryRaw: vi.fn(),
  actionFindMany: vi.fn(),
  resultFindMany: vi.fn(),
  rateFindMany: vi.fn(),
  connectionFindMany: vi.fn(),
  memberFindMany: vi.fn(),
  uploadLinkFindMany: vi.fn(),
  usage: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: { findMany: db.workspaceFindMany, findUnique: db.workspaceFindUnique },
    workspaceMember: { groupBy: db.memberGroupBy, findMany: db.memberFindMany },
    socialConnection: { groupBy: db.connectionGroupBy, findMany: db.connectionFindMany },
    postJob: { findMany: db.postJobFindMany },
    adminAction: { findMany: db.actionFindMany },
    postJobResult: { findMany: db.resultFindMany },
    rateLimitEntry: { findMany: db.rateFindMany },
    workspaceUploadLink: { findMany: db.uploadLinkFindMany },
    $queryRaw: db.queryRaw,
  },
}));
vi.mock("@/server/usage/workspaceUsage", () => ({ getWorkspaceUsageOrNull: db.usage }));

import { AI_LIMITS } from "@/lib/aiGuards";
import { PLANS } from "@/lib/plans";
import { UNCONFIRMED_UPLOAD_BYTES_PER_DAY, UPLOAD_BYTES_PER_DAY } from "@/app/api/upload/uploadBudget";
import { DEFAULT_WORKSPACE_LIMITS } from "@/lib/usageLimits";

import { aiOwnerDayKey, uploadBytesDayKey } from "./personUsage";
import { ADMIN_MEMBERS_SHOWN, ADMIN_PAGE_SIZE, getAdminWorkspaceDetail, listAdminWorkspaces } from "./queries";

const NOW = new Date("2026-11-10T12:00:00Z");
const CREATED_A = new Date("2026-11-01T00:00:00Z");
const CREATED_B = new Date("2026-10-01T00:00:00Z");

function workspaceRow(id: string, createdAt: Date, owners: string[], extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Name ${id}`,
    createdAt,
    pausedAt: null,
    members: owners.map((email) => ({ user: { email, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") } })),
    ...extra,
  };
}

function stubCounts() {
  db.memberGroupBy.mockResolvedValue([
    { workspaceId: "ws-a", _count: { _all: 3 } },
    { workspaceId: "ws-b", _count: { _all: 1 } },
  ]);
  db.connectionGroupBy.mockResolvedValue([
    { workspaceId: "ws-a", platform: "x", needsReconnect: false },
    { workspaceId: "ws-a", platform: "instagram", needsReconnect: true },
    { workspaceId: "ws-b", platform: "youtube", needsReconnect: false },
  ]);
  // R88-N item 4: posts, counted as the report and Needs you count them. In
  // ws-a: a Feed and Story pair (one post), a partly failed post (published
  // and a problem), a plain post; a failed pair (one problem).
  const job = (id: string, workspaceId: string, storyOfPostJobId: string | null = null) => ({
    id,
    workspaceId,
    storyOfPostJobId,
  });
  db.postJobFindMany.mockImplementation(async ({ where }: { where: { results?: unknown; OR?: unknown } }) => {
    if (where.results) {
      return [job("feed-1", "ws-a"), job("story-1", "ws-a", "feed-1"), job("partly", "ws-a"), job("plain", "ws-a")];
    }
    return [
      job("partly", "ws-a"),
      job("feed-2", "ws-a"),
      job("story-2", "ws-a", "feed-2"),
      ...["b1", "b2", "b3", "b4"].map((id) => job(id, "ws-b")),
    ];
  });
  db.queryRaw.mockResolvedValue([
    { workspaceId: "ws-a", total: BigInt(3_000_000_000) },
    { workspaceId: "ws-b", total: 1024 },
  ]);
}

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.resultFindMany.mockResolvedValue([]);
  db.rateFindMany.mockResolvedValue([]);
  db.connectionFindMany.mockResolvedValue([]);
  db.memberFindMany.mockResolvedValue([]);
  db.uploadLinkFindMany.mockResolvedValue([]);
});

describe("listAdminWorkspaces", () => {
  it("lists newest first, 50 a page, with each workspace's counts from grouped queries", async () => {
    db.workspaceFindMany.mockResolvedValue([
      workspaceRow("ws-a", CREATED_A, ["a1@example.com", "a2@example.com"], { pausedAt: NOW }),
      workspaceRow("ws-b", CREATED_B, ["b@example.com"], { trialEndsAt: new Date("2026-11-01T00:00:00Z") }),
    ]);
    stubCounts();

    const result = await listAdminWorkspaces({ search: "", page: 0, now: NOW });

    const query = db.workspaceFindMany.mock.calls[0][0];
    expect(query.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(query.skip).toBe(0);
    expect(query.take).toBe(ADMIN_PAGE_SIZE + 1);
    expect(query.where).toEqual({});
    expect(ADMIN_PAGE_SIZE).toBe(50);

    // One grouped query each, bounded to the workspaces on the page.
    for (const groupBy of [db.memberGroupBy, db.connectionGroupBy]) {
      expect(groupBy).toHaveBeenCalledTimes(1);
      expect(groupBy.mock.calls[0][0].where.workspaceId).toEqual({ in: ["ws-a", "ws-b"] });
    }
    expect(db.queryRaw).toHaveBeenCalledTimes(1);
    // Published: a result that succeeded in the window, as the report's "Posts
    // published". A problem: as Needs you's "didn't fully go out".
    const since = new Date("2026-10-11T12:00:00Z");
    expect(db.postJobFindMany).toHaveBeenCalledTimes(2);
    expect(db.postJobFindMany.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining([
        {
          where: {
            workspaceId: { in: ["ws-a", "ws-b"] },
            // R88-N fix round 1: the result's own workspace id too, so the
            // [workspaceId, updatedAt] index bounds the read, as the report's does.
            results: { some: { workspaceId: { in: ["ws-a", "ws-b"] }, status: "success", updatedAt: { gte: since } } },
          },
          select: { id: true, workspaceId: true, storyOfPostJobId: true },
        },
        {
          where: {
            workspaceId: { in: ["ws-a", "ws-b"] },
            updatedAt: { gte: since },
            status: { not: "cancelled" },
            OR: [{ status: "failed" }, { results: { some: { status: "failed" } } }],
          },
          select: { id: true, workspaceId: true, storyOfPostJobId: true },
        },
      ]),
    );

    expect(result.hasNextPage).toBe(false);
    expect(result.rows).toEqual([
      {
        id: "ws-a",
        name: "Name ws-a",
        createdAt: CREATED_A,
        ownerEmails: ["a1@example.com", "a2@example.com"],
        memberCount: 3,
        platforms: ["instagram", "x"],
        reconnectPlatforms: ["instagram"],
        // The pair once, the partly failed post, the plain post.
        published30d: 3,
        // The partly failed post and the failed pair once.
        failed30d: 2,
        storageBytes: 3_000_000_000,
        pausedAt: NOW,
        // 21a: computed from the plan columns; this row was never offered a trial.
        planState: "exempt",
        stripeLinked: false,
      },
      {
        id: "ws-b",
        name: "Name ws-b",
        createdAt: CREATED_B,
        ownerEmails: ["b@example.com"],
        memberCount: 1,
        platforms: ["youtube"],
        reconnectPlatforms: [],
        published30d: 0,
        failed30d: 4,
        storageBytes: 1024,
        pausedAt: null,
        planState: "ended",
        stripeLinked: false,
      },
    ]);
  });

  it("selects only what the list shows", async () => {
    db.workspaceFindMany.mockResolvedValue([]);
    await listAdminWorkspaces({ search: "", page: 0, now: NOW });
    expect(db.workspaceFindMany.mock.calls[0][0].select).toEqual({
      id: true,
      name: true,
      createdAt: true,
      pausedAt: true,
      // 21a: the plan columns, always: the list shows each workspace's plan state.
      billingExempt: true,
      plan: true,
      planStatus: true,
      trialEndsAt: true,
      currentPeriodEnd: true,
      planPaidAt: true,
      // R93-F: only to mark the row "Stripe linked"; the ids never leave the query.
      stripeCustomerId: true,
      stripeSubscriptionId: true,
      members: {
        where: { role: "owner" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        // R93-F: confirmed or not, so an operator among the owners reads billed by hand.
        select: { user: { select: { email: true, emailVerifiedAt: true } } },
      },
    });
    expect(db.connectionGroupBy).not.toHaveBeenCalled();
  });

  it("returns exactly the documented fields per row", async () => {
    db.workspaceFindMany.mockResolvedValue([
      { ...workspaceRow("ws-a", CREATED_A, ["a@example.com"]), secret: "x", companyWebsite: "y" },
    ]);
    stubCounts();
    const { rows } = await listAdminWorkspaces({ search: "", page: 0, now: NOW });
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        "createdAt",
        "failed30d",
        "id",
        "memberCount",
        "name",
        "ownerEmails",
        "pausedAt",
        "planState",
        "platforms",
        "published30d",
        "reconnectPlatforms",
        "storageBytes",
        "stripeLinked",
      ].sort(),
    );
  });

  it("R93-F: the list reads an operator-owned ended trial as billed by hand only with billing on", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    const ended = { trialEndsAt: new Date("2026-11-01T00:00:00Z") };
    db.workspaceFindMany.mockResolvedValue([
      workspaceRow("ws-a", CREATED_A, ["x@example.com", "ops@example.com"], ended),
      workspaceRow("ws-b", CREATED_B, ["b@example.com"], ended),
    ]);
    stubCounts();
    vi.stubEnv("BILLING_ENABLED", "true");
    expect((await listAdminWorkspaces({ search: "", page: 0, now: NOW })).rows.map((row) => row.planState)).toEqual([
      "exempt",
      "ended",
    ]);
    vi.stubEnv("BILLING_ENABLED", "");
    expect((await listAdminWorkspaces({ search: "", page: 0, now: NOW })).rows.map((row) => row.planState)).toEqual([
      "ended",
      "ended",
    ]);
    vi.unstubAllEnvs();
  });

  it("marks a row Stripe linked when a Stripe customer or subscription is stored, without the ids", async () => {
    db.workspaceFindMany.mockResolvedValue([
      workspaceRow("ws-a", CREATED_A, ["a@example.com"], { stripeCustomerId: "cus_test", stripeSubscriptionId: null }),
      workspaceRow("ws-b", CREATED_B, ["b@example.com"], { stripeCustomerId: null, stripeSubscriptionId: "sub_test" }),
      workspaceRow("ws-c", CREATED_B, ["c@example.com"], { stripeCustomerId: null, stripeSubscriptionId: null }),
    ]);
    stubCounts();
    const { rows } = await listAdminWorkspaces({ search: "", page: 0, now: NOW });
    expect(rows.map((row) => row.stripeLinked)).toEqual([true, true, false]);
    expect(JSON.stringify(rows)).not.toMatch(/cus_test|sub_test/);
  });

  it("searches the workspace name and the owners' emails, nothing else", async () => {
    db.workspaceFindMany.mockResolvedValue([]);
    await listAdminWorkspaces({ search: "  Surf  ", page: 2, now: NOW });
    const query = db.workspaceFindMany.mock.calls[0][0];
    expect(query.where).toEqual({
      OR: [
        { name: { contains: "Surf", mode: "insensitive" } },
        {
          members: {
            some: { role: "owner", user: { email: { contains: "Surf", mode: "insensitive" } } },
          },
        },
      ],
    });
    expect(query.skip).toBe(100);
  });

  // R67: cut in whole graphemes within 100 code points, never half an emoji.
  it("keeps an emoji at the 100th place whole, and drops one past it whole", async () => {
    db.workspaceFindMany.mockResolvedValue([]);
    await listAdminWorkspaces({ search: `${"a".repeat(99)}🌊 more`, page: 0, now: NOW });
    expect(db.workspaceFindMany.mock.calls[0][0].where.OR[0].name.contains).toBe(`${"a".repeat(99)}🌊`);

    await listAdminWorkspaces({ search: `${"a".repeat(100)}🌊`, page: 0, now: NOW });
    expect(db.workspaceFindMany.mock.calls[1][0].where.OR[0].name.contains).toBe("a".repeat(100));
  });

  it("says when there is a next page and shows only 50", async () => {
    db.workspaceFindMany.mockResolvedValue(
      Array.from({ length: 51 }, (_, i) => workspaceRow(`ws-${i}`, CREATED_A, [])),
    );
    db.memberGroupBy.mockResolvedValue([]);
    db.connectionGroupBy.mockResolvedValue([]);
    db.postJobFindMany.mockResolvedValue([]);
    db.queryRaw.mockResolvedValue([]);
    const result = await listAdminWorkspaces({ search: "", page: 0, now: NOW });
    expect(result.rows).toHaveLength(50);
    expect(result.hasNextPage).toBe(true);
    expect(db.memberGroupBy.mock.calls[0][0].where.workspaceId.in).toHaveLength(50);
  });
});

describe("getAdminWorkspaceDetail", () => {
  const USAGE = {
    postsToday: { used: 3, limit: 50, resetsAt: NOW },
    xPostsThisMonth: { used: 1, limit: 30, resetsAt: NOW },
    youtubeUploadsToday: { used: 0, limit: 10, resetsAt: NOW },
    storage: { used: 10, limit: 100, resetsAt: null },
  };

  it("is null for a workspace that does not exist", async () => {
    db.workspaceFindUnique.mockResolvedValue(null);
    expect(await getAdminWorkspaceDetail("nope", NOW)).toBeNull();
    expect(db.actionFindMany).not.toHaveBeenCalled();
  });

  it("shows the row, the limits beside the defaults, the usage, the pause and the last 50 actions", async () => {
    db.workspaceFindUnique.mockResolvedValue({
      ...workspaceRow("ws-a", CREATED_A, ["a@example.com"]),
      pausedAt: NOW,
      pausedReason: "Unpaid invoice.",
      limitPostsPerDay: 50,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: 100,
    });
    stubCounts();
    db.usage.mockResolvedValue(USAGE);
    db.actionFindMany.mockResolvedValue([
      { id: "act-1", createdAt: NOW, operatorEmail: "ops@example.com", action: "pause", detail: { old: {}, new: {} } },
    ]);

    const detail = await getAdminWorkspaceDetail("ws-a", NOW);

    expect(db.workspaceFindUnique.mock.calls[0][0]).toEqual({
      where: { id: "ws-a" },
      select: {
        id: true,
        name: true,
        createdAt: true,
        pausedAt: true,
        pausedReason: true,
        limitPostsPerDay: true,
        limitXPostsPerMonth: true,
        limitYoutubeUploadsPerDay: true,
        limitStorageMb: true,
        billingExempt: true,
        plan: true,
        planStatus: true,
        trialEndsAt: true,
        currentPeriodEnd: true,
        planPaidAt: true,
        // R93-F: the row's Stripe linked mark, as the list reads it.
        stripeCustomerId: true,
        stripeSubscriptionId: true,
        members: {
          where: { role: "owner" },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: { user: { select: { id: true, email: true, emailVerifiedAt: true } } },
        },
      },
    });
    expect(db.actionFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-a" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 50,
      select: { id: true, createdAt: true, operatorEmail: true, action: true, detail: true },
    });
    expect(db.usage).toHaveBeenCalledWith("ws-a", NOW);

    expect(Object.keys(detail!).sort()).toEqual(
      [
        "actions",
        "billing",
        "connections",
        "defaultLimits",
        "effectiveLimits",
        "failures",
        "members",
        "overrides",
        "pausedReason",
        "peopleUsage",
        "uploadLinks",
        "usage",
        "workspace",
      ].sort(),
    );
    expect(detail!.workspace).toMatchObject({ id: "ws-a", memberCount: 3, reconnectPlatforms: ["instagram"], pausedAt: NOW });
    expect(detail!.pausedReason).toBe("Unpaid invoice.");
    expect(detail!.overrides).toEqual({
      limitPostsPerDay: 50,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: 100,
    });
    expect(detail!.effectiveLimits.postsPerDay).toBe(50);
    expect(detail!.effectiveLimits.storageBytes).toBe(100 * 1024 * 1024);
    expect(detail!.defaultLimits.postsPerDay).toBe(
      Number(process.env.LIMIT_POSTS_PER_DAY ?? DEFAULT_WORKSPACE_LIMITS.postsPerDay),
    );
    expect(detail!.usage).toBe(USAGE);
    expect(detail!.actions).toHaveLength(1);
  });
});

// 21a: the stored plan fields and the computed state, billing on or off.
// R106-L fix round 3: a client upload link's files sit in `ul/<link id>/` in
// the Blob store; the workspace page names its links' ids so a big folder there
// can be matched to the workspace. Never a token, sealed or hashed.
describe("getAdminWorkspaceDetail upload links", () => {
  it("lists the workspace's upload link ids, newest first, with when each was made and revoked, and nothing of the token", async () => {
    db.workspaceFindUnique.mockResolvedValue(workspaceRow("ws-a", CREATED_A, ["a@example.com"]));
    stubCounts();
    db.usage.mockResolvedValue(null);
    db.actionFindMany.mockResolvedValue([]);
    const made = new Date("2026-11-02T10:00:00Z");
    const revoked = new Date("2026-11-05T10:00:00Z");
    db.uploadLinkFindMany.mockResolvedValue([
      { id: "link-new", createdAt: made, revokedAt: null },
      { id: "link-old", createdAt: CREATED_A, revokedAt: revoked },
    ]);

    const detail = await getAdminWorkspaceDetail("ws-a", NOW);

    expect(db.uploadLinkFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-a" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, createdAt: true, revokedAt: true },
    });
    expect(detail!.uploadLinks).toEqual([
      { id: "link-new", createdAt: made, revokedAt: null },
      { id: "link-old", createdAt: CREATED_A, revokedAt: revoked },
    ]);
  });
});

describe("getAdminWorkspaceDetail billing", () => {
  function stubDetail(extra: Record<string, unknown>) {
    db.workspaceFindUnique.mockResolvedValue({
      ...workspaceRow("ws-a", CREATED_A, ["a@example.com"]),
      pausedReason: null,
      limitPostsPerDay: null,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: null,
      billingExempt: false,
      plan: null,
      planStatus: null,
      trialEndsAt: null,
      currentPeriodEnd: null,
      planPaidAt: null,
      ...extra,
    });
    stubCounts();
    db.usage.mockResolvedValue(null);
    db.actionFindMany.mockResolvedValue([]);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("with billing off, shows the stored fields and the state they would give, and that it is off", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    const trialEndsAt = new Date("2026-11-20T00:00:00Z");
    stubDetail({ trialEndsAt });
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.billing).toEqual({
      enabled: false,
      state: "trial",
      billingExempt: false,
      plan: null,
      planStatus: null,
      trialEndsAt,
      currentPeriodEnd: null,
      planPaidAt: null,
    });
    expect(detail!.workspace.planState).toBe("trial");
  });

  // R10 review, low 1: whether Stripe's invoice.paid has been recorded, so a missing webhook event shows.
  it("carries when a paid invoice was recorded", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const planPaidAt = new Date("2026-11-01T01:00:00Z");
    stubDetail({ plan: "growth", planStatus: "active", currentPeriodEnd: new Date("2026-12-01T00:00:00Z"), planPaidAt });
    expect((await getAdminWorkspaceDetail("ws-a", NOW))!.billing).toMatchObject({ planPaidAt });
  });

  it("with billing on, a workspace never offered a trial is exempt and its limits are today's", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    stubDetail({});
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.billing.enabled).toBe(true);
    expect(detail!.billing.state).toBe("exempt");
    expect(detail!.effectiveLimits).toEqual(detail!.defaultLimits);
    expect(detail!.defaultLimits.postsPerDay).toBe(
      Number(process.env.LIMIT_POSTS_PER_DAY ?? DEFAULT_WORKSPACE_LIMITS.postsPerDay),
    );
  });

  it("R93-F: billing on, an ended trial with an operator among the owners reads billed by hand, from the owners already read", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.stubEnv("ADMIN_EMAILS", "a@example.com");
    stubDetail({ trialEndsAt: new Date("2026-11-01T00:00:00Z") });
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.billing).toMatchObject({ state: "exempt", operatorOwned: true });
    expect(detail!.workspace.planState).toBe("exempt");
    expect(db.memberFindMany).toHaveBeenCalledTimes(1);
  });

  it("R93-F: billing off, the same workspace reads as its columns say, as before", async () => {
    vi.stubEnv("BILLING_ENABLED", "");
    vi.stubEnv("ADMIN_EMAILS", "a@example.com");
    stubDetail({ trialEndsAt: new Date("2026-11-01T00:00:00Z") });
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.billing.state).toBe("ended");
    expect(detail!.billing).not.toHaveProperty("operatorOwned");
  });

  it("with billing on, the limits in effect and the defaults are the plan's", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    stubDetail({ plan: "pro", planStatus: "active", limitPostsPerDay: 3 });
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.billing.state).toBe("active");
    expect(detail!.effectiveLimits.postsPerDay).toBe(3);
    expect(detail!.effectiveLimits.xPostsPerMonth).toBe(PLANS.pro.limits.xPostsPerMonth);
    expect(detail!.defaultLimits.postsPerDay).toBe(PLANS.pro.limits.postsPerDay);
  });
});

// R85-S item 2: why recent posts failed, without a caption or customer text.
describe("getAdminWorkspaceDetail failed results", () => {
  function stubDetail() {
    db.workspaceFindUnique.mockResolvedValue({
      ...workspaceRow("ws-a", CREATED_A, []),
      pausedReason: null,
      limitPostsPerDay: null,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: null,
    });
    stubCounts();
    db.usage.mockResolvedValue(null);
    db.actionFindMany.mockResolvedValue([]);
  }

  it("reads the last 20 failed results of this workspace in one indexed query", async () => {
    stubDetail();
    await getAdminWorkspaceDetail("ws-a", NOW);
    expect(db.resultFindMany).toHaveBeenCalledTimes(1);
    expect(db.resultFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-a", status: "failed" },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 20,
      select: { postJobId: true, platform: true, errorCode: true, updatedAt: true, postJob: { select: { retriedAt: true } } },
    });
  });

  it("gives the time, platform, error code, post id and whether Retry was used, nothing else", async () => {
    stubDetail();
    const failedAt = new Date("2026-11-09T08:00:00Z");
    db.resultFindMany.mockResolvedValue([
      { postJobId: "job-1", platform: "x", errorCode: "RATE_LIMITED", updatedAt: failedAt, postJob: { retriedAt: NOW } },
      { postJobId: "job-2", platform: "youtube", errorCode: null, updatedAt: failedAt, postJob: { retriedAt: null } },
    ]);
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.failures).toEqual([
      { postJobId: "job-1", platform: "x", errorCode: "RATE_LIMITED", failedAt, retried: true },
      { postJobId: "job-2", platform: "youtube", errorCode: null, failedAt, retried: false },
    ]);
  });
});

// R85-S item 3: each owner's AI calls and upload bytes today, read from the counters.
describe("getAdminWorkspaceDetail people's usage today", () => {
  function stubDetail(extra: Record<string, unknown> = {}) {
    db.workspaceFindUnique.mockResolvedValue({
      ...workspaceRow("ws-a", CREATED_A, []),
      members: [
        { user: { id: "u-1", email: "a@example.com", emailVerifiedAt: NOW } },
        { user: { id: "u-2", email: "b@example.com", emailVerifiedAt: null } },
      ],
      pausedReason: null,
      ...extra,
      limitPostsPerDay: null,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: null,
    });
    stubCounts();
    db.usage.mockResolvedValue(null);
    db.actionFindMany.mockResolvedValue([]);
  }

  it("reads every owner's two counters in one query and gives calls and bytes", async () => {
    stubDetail();
    db.rateFindMany.mockResolvedValue([
      { key: aiOwnerDayKey("u-1", NOW), count: 12 },
      { key: uploadBytesDayKey("u-1", NOW), count: 2048 },
    ]);
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(db.rateFindMany).toHaveBeenCalledTimes(1);
    expect(db.rateFindMany.mock.calls[0][0].where.key.in.sort()).toEqual(
      [
        aiOwnerDayKey("u-1", NOW),
        uploadBytesDayKey("u-1", NOW),
        aiOwnerDayKey("u-2", NOW),
        uploadBytesDayKey("u-2", NOW),
      ].sort(),
    );
    expect(detail!.peopleUsage).toEqual([
      {
        email: "a@example.com",
        aiCalls: 12,
        uploadBytes: 2048 * 1024,
        aiLimit: AI_LIMITS.ownerDailyCalls,
        uploadLimitBytes: UPLOAD_BYTES_PER_DAY,
        smallAllowance: false,
      },
      {
        email: "b@example.com",
        aiCalls: 0,
        uploadBytes: 0,
        aiLimit: AI_LIMITS.unconfirmedOwnerDailyCalls,
        uploadLimitBytes: UNCONFIRMED_UPLOAD_BYTES_PER_DAY,
        smallAllowance: true,
      },
    ]);
  });

  // R85 lead: the page shows the limit the app enforces here. An unconfirmed
  // owner gets the small allowance only where the post pools count, so not in
  // an exempt (or the operator's, or a paying) workspace.
  // R85 lead: where an operator owns the workspace the AI budget keeps no per-person counter.
  it("gives no per-person AI limit where an operator owns the workspace", async () => {
    vi.stubEnv("ADMIN_EMAILS", "a@example.com");
    try {
      stubDetail();
      db.rateFindMany.mockResolvedValue([]);
      const detail = await getAdminWorkspaceDetail("ws-a", NOW);
      expect(detail!.peopleUsage!.map((person) => [person.aiLimit, person.smallAllowance])).toEqual([
        [null, false],
        [null, false],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("gives an unconfirmed owner of an exempt workspace the full limits", async () => {
    stubDetail({ billingExempt: true });
    db.rateFindMany.mockResolvedValue([]);
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.peopleUsage![1]).toEqual({
      email: "b@example.com",
      aiCalls: 0,
      uploadBytes: 0,
      aiLimit: AI_LIMITS.ownerDailyCalls,
      uploadLimitBytes: UPLOAD_BYTES_PER_DAY,
      smallAllowance: false,
    });
  });

  it("is null when the counters can't be read, and the page still gets everything else", async () => {
    stubDetail();
    db.rateFindMany.mockRejectedValue(new Error("down"));
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(detail!.peopleUsage).toBeNull();
    expect(detail!.workspace.id).toBe("ws-a");
  });
});

// R85-S fix round 1: which account is connected, and who is a member.
describe("getAdminWorkspaceDetail connections and members", () => {
  function stubDetail() {
    db.workspaceFindUnique.mockResolvedValue({
      ...workspaceRow("ws-a", CREATED_A, []),
      pausedReason: null,
      limitPostsPerDay: null,
      limitXPostsPerMonth: null,
      limitYoutubeUploadsPerDay: null,
      limitStorageMb: null,
    });
    stubCounts();
    db.usage.mockResolvedValue(null);
    db.actionFindMany.mockResolvedValue([]);
  }

  it("gives each connection's id, the name Settings shows and when it was connected, never a token or raw metadata", async () => {
    stubDetail();
    const connectedAt = new Date("2026-11-05T09:00:00Z");
    db.connectionFindMany.mockResolvedValue([
      {
        id: "conn-1",
        platform: "facebook_page",
        accountIdentifier: "1234567890",
        metadata: { pageName: "Surf Co Page", pageAccessToken: "secret" },
        needsReconnect: false,
        createdAt: connectedAt,
      },
      {
        id: "conn-2",
        platform: "google_business_profile",
        accountIdentifier: "accounts/1",
        metadata: { locationTitle: "Surf Co Beach" },
        needsReconnect: true,
        createdAt: connectedAt,
      },
    ]);
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    const query = db.connectionFindMany.mock.calls[0][0];
    expect(query.where).toEqual({ workspaceId: "ws-a" });
    expect(query.select).toEqual({
      id: true,
      platform: true,
      accountIdentifier: true,
      metadata: true,
      needsReconnect: true,
      createdAt: true,
    });
    expect(detail!.connections).toEqual([
      { id: "conn-1", platform: "facebook_page", name: "Surf Co Page", connectedAt },
      { id: "conn-2", platform: "google_business_profile", name: "Surf Co Beach", connectedAt },
    ]);
    expect(JSON.stringify(detail!.connections)).not.toContain("secret");
  });

  it("lists every member's email and role, owners first", async () => {
    stubDetail();
    db.memberFindMany.mockResolvedValue([
      { role: "owner", user: { email: "a@example.com" } },
      { role: "member", user: { email: "m@example.com" } },
    ]);
    const detail = await getAdminWorkspaceDetail("ws-a", NOW);
    expect(db.memberFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-a" },
      orderBy: [{ role: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      take: ADMIN_MEMBERS_SHOWN,
      select: { role: true, user: { select: { email: true } } },
    });
    expect(detail!.members).toEqual([
      { email: "a@example.com", role: "owner" },
      { email: "m@example.com", role: "member" },
    ]);
  });
});
