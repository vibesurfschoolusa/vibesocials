import { beforeEach, describe, expect, it, vi } from "vitest";

import { makeWorkspaceContext } from "../../__test-helpers__/workspaceContextMock";

/**
 * GET /api/dashboard/summary. The database is a small in-memory stand-in that
 * evaluates the Prisma `where` clauses the route sends against a list of rows,
 * so each test states which posts exist and checks what is counted.
 */

type Row = Record<string, unknown>;

const { state, getWorkspaceContextMock, checkRateLimitMock, afterMock, notifyOperatorMock, recentlySentMock, overviewMock } = vi.hoisted(() => ({
  state: { reminders: 0 as number | Error, jobs: [] as Row[], connections: [] as Row[], calls: [] as string[], memberships: 1 },
  overviewMock: vi.fn(),
  getWorkspaceContextMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
  afterMock: vi.fn(),
  notifyOperatorMock: vi.fn(),
  recentlySentMock: vi.fn(),
}));

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return value instanceof Date && value.getTime() === cond.getTime();
  if (typeof cond !== "object") return value === cond;
  const ops = cond as Record<string, unknown>;
  for (const [op, arg] of Object.entries(ops)) {
    const ok = (() => {
      switch (op) {
        case "in":
          return (arg as unknown[]).includes(value);
        case "notIn":
          return !(arg as unknown[]).includes(value);
        case "not":
          return !matchValue(value, arg);
        case "gt":
          return value instanceof Date && value.getTime() > (arg as Date).getTime();
        case "gte":
          return value instanceof Date && value.getTime() >= (arg as Date).getTime();
        case "lt":
          return value instanceof Date && value.getTime() < (arg as Date).getTime();
        case "lte":
          return value instanceof Date && value.getTime() <= (arg as Date).getTime();
        case "equals":
          return matchValue(value, arg);
        case "some":
          return Array.isArray(value) && value.some((item) => matches(item as Row, arg as Row));
        case "none":
          return Array.isArray(value) && !value.some((item) => matches(item as Row, arg as Row));
        default:
          throw new Error(`stand-in does not know the operator ${op}`);
      }
    })();
    if (!ok) return false;
  }
  return true;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === "AND") return (cond as Row[]).every((w) => matches(row, w));
    if (key === "OR") return (cond as Row[]).some((w) => matches(row, w));
    if (key === "NOT") {
      const list = Array.isArray(cond) ? (cond as Row[]) : [cond as Row];
      return list.every((w) => !matches(row, w));
    }
    return matchValue(row[key], cond);
  });
}

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: {
      count: async ({ where }: { where: Row }) => {
        state.calls.push("postJob.count");
        return state.jobs.filter((job) => matches(job, where)).length;
      },
      findFirst: async ({ where, orderBy }: { where: Row; orderBy: Row | Row[] }) => {
        state.calls.push("postJob.findFirst");
        // Postgres order: the route's keys in turn, with an unset value last
        // unless the key asks for nulls first.
        const rank = (value: unknown) => (value instanceof Date ? value.getTime() : value === null ? null : String(value));
        const hits = state.jobs
          .filter((job) => matches(job, where))
          .sort((a, b) => {
            for (const key of Array.isArray(orderBy) ? orderBy : [orderBy]) {
              const [field, spec] = Object.entries(key)[0];
              const { sort, nulls } =
                typeof spec === "string" ? { sort: spec, nulls: "last" } : (spec as { sort: string; nulls: string });
              const x = rank(a[field]);
              const y = rank(b[field]);
              if (x === y) continue;
              if (x === null || y === null) return (x === null) === (nulls === "first") ? -1 : 1;
              return (x < y ? -1 : 1) * (sort === "asc" ? 1 : -1);
            }
            return 0;
          });
        return hits[0] ?? null;
      },
      // Only the matching Story halves, or the feed jobs they name (R2-client-journey L1);
      // never every job, and only the pair columns.
      findMany: async ({ where, select }: { where: Row; select: Row }) => {
        const bounded = Boolean(where?.storyOfPostJobId) || Array.isArray((where?.id as Row | undefined)?.in);
        if (!bounded || JSON.stringify(select) !== JSON.stringify({ id: true, storyOfPostJobId: true })) {
          throw new Error("the summary must not load every job");
        }
        state.calls.push("postJob.findMany");
        return state.jobs
          .filter((job) => matches(job, where))
          .map((job) => ({ id: job.id, storyOfPostJobId: job.storyOfPostJobId }));
      },
    },
    reviewAsk: {
      count: async ({ where }: { where: Row }) => {
        expect(where.workspaceId).toBe("ws-1");
        if (state.reminders instanceof Error) throw state.reminders;
        return state.reminders;
      },
    },
    workspaceMember: {
      count: async ({ where }: { where: Row }) => {
        state.calls.push("workspaceMember.count");
        expect(where).toEqual({ userId: "user-1" });
        return state.memberships;
      },
    },
    socialConnection: {
      count: async ({ where }: { where: Row }) => {
        state.calls.push("socialConnection.count");
        return state.connections.filter((c) => matches(c, where)).length;
      },
      findFirst: async ({ where, select }: { where: Row; select: Row }) => {
        state.calls.push("socialConnection.findFirst");
        expect(select).toEqual({ metadata: true });
        return state.connections.find((c) => matches(c, where)) ?? null;
      },
    },
  },
}));
vi.mock("@/lib/workspace", () => ({ getWorkspaceContext: getWorkspaceContextMock }));
// R82-OP: the overdue check runs after the response (after()), collected here.
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: afterMock,
}));
vi.mock("@/server/notifications/operatorNotice", () => ({
  notifyOperator: notifyOperatorMock,
  operatorNoticeRecentlySent: recentlySentMock,
}));
vi.mock("@/lib/rateLimit", () => ({ checkRateLimit: checkRateLimitMock }));
vi.mock("@/server/overview/workspaceOverview", () => ({ getWorkspacesNeedingAttention: overviewMock }));

import {
  MISSING_WORKSPACE_ID_CODE,
  WORKSPACE_CHANGED_CODE,
  WORKSPACE_CHANGED_SAVE_MESSAGE,
} from "@/lib/workspaceChanged";
import { GET } from "./route";

/** R32: a read from a page drawn for `workspaceId` (the mock's own by default; null sends none). */
function req(workspaceId: string | null = "ws-1", query = ""): Request {
  const address = new URL(`http://localhost/api/dashboard/summary${query}`);
  if (workspaceId !== null) address.searchParams.set("workspaceId", workspaceId);
  return new Request(address);
}

const NOW = new Date("2026-11-14T12:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
const ahead = (hours: number) => new Date(NOW.getTime() + hours * 60 * 60 * 1000);

let nextId = 0;
function job(fields: Row): Row {
  nextId += 1;
  return {
    id: `job-${nextId}`,
    workspaceId: "ws-1",
    status: "completed",
    createdAt: ago(1),
    updatedAt: ago(1),
    scheduledFor: null,
    submittedForApprovalAt: null,
    approvedAt: null,
    clientChangeRequestedAt: null,
    storyOfPostJobId: null,
    publishMetadata: null,
    baseCaption: "secret caption",
    results: [],
    ...fields,
  };
}

async function summary() {
  const response = await GET(req());
  return { status: response.status, body: await response.json() };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  state.reminders = 0;
  state.jobs = [];
  state.connections = [];
  state.calls = [];
  state.memberships = 1;
  overviewMock.mockReset();
  getWorkspaceContextMock.mockReset();
  getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext());
  checkRateLimitMock.mockReset();
  checkRateLimitMock.mockResolvedValue({ allowed: true });
  afterMock.mockReset();
  notifyOperatorMock.mockReset();
  notifyOperatorMock.mockResolvedValue(true);
  recentlySentMock.mockReset();
  recentlySentMock.mockReturnValue(false);
});

/** Runs what the route left for after the response, as Next does. */
async function runAfter() {
  for (const [task] of afterMock.mock.calls) await (task as () => Promise<void>)();
}

// R32 publishing L1: a page drawn for another workspace (another tab switched)
// gets the switch sentence, never this workspace's numbers.
describe("GET /api/dashboard/summary - the page's workspace", () => {
  it("409s another workspace's id and reads nothing", async () => {
    const res = await GET(req("ws-2"));
    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual({ error: WORKSPACE_CHANGED_SAVE_MESSAGE, code: WORKSPACE_CHANGED_CODE });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it("400s a page that sent no id and reads nothing", async () => {
    const res = await GET(req(null));
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe(MISSING_WORKSPACE_ID_CODE);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });
});

describe("GET /api/dashboard/summary", () => {
  it("401s when signed out and reads nothing", async () => {
    getWorkspaceContextMock.mockResolvedValue(null);
    const { status } = await summary();
    expect(status).toBe(401);
    expect(state.calls).toEqual([]);
  });

  it("429s when rate-limited, keyed on the user", async () => {
    checkRateLimitMock.mockResolvedValue({ allowed: false, retryAfterSeconds: 7 });
    const response = await GET(req());
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("7");
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", route: "dashboard/summary" }),
    );
    expect(state.calls).toEqual([]);
  });

  it("answers zeros and no next post for an empty workspace", async () => {
    const { status, body } = await summary();
    expect(status).toBe(200);
    expect(body).toEqual({
      problemsLast7Days: 0,
      awaitingYourApproval: 0,
      clientChangesRequested: 0,
      nextScheduled: null,
      chooseGoogleLocation: null,
      addManyIncluded: true,
      otherWorkspaces: null,
      reviewReminders: 0,
    });
  });

  // R5-new-customer L6: Needs you offers Add many only where the plan includes it.
  it("says Add many is not included on a plan without it (billing on)", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    const context = makeWorkspaceContext();
    getWorkspaceContextMock.mockResolvedValue({
      ...context,
      workspace: { ...context.workspace, billingExempt: false, plan: "starter", planStatus: "active" },
    });
    try {
      expect((await summary()).body.addManyIncluded).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // F4 (R1 M4): a Google listing connected without a location fails every Google post.
  describe("chooseGoogleLocation", () => {
    const google = (metadata: unknown, workspaceId = "ws-1") => ({
      workspaceId,
      platform: "google_business_profile",
      metadata,
    });

    it("names the workspace when its Google connection has no location chosen", async () => {
      state.connections = [google({ locationName: null })];
      expect((await summary()).body.chooseGoogleLocation).toBe("Acme");
    });

    it("also for a connection with no metadata at all, or an empty location", async () => {
      state.connections = [google(null)];
      expect((await summary()).body.chooseGoogleLocation).toBe("Acme");
      state.connections = [google({ locationName: "  " })];
      expect((await summary()).body.chooseGoogleLocation).toBe("Acme");
    });

    it("is null once a location is chosen", async () => {
      state.connections = [google({ locationName: "locations/123", locationTitle: "Surf Co" })];
      expect((await summary()).body.chooseGoogleLocation).toBeNull();
    });

    it("is null without a Google connection, or for another workspace's", async () => {
      state.connections = [{ workspaceId: "ws-1", platform: "x", metadata: null }, google(null, "ws-2")];
      expect((await summary()).body.chooseGoogleLocation).toBeNull();
    });

    it("is null for a member, and nothing is read: only an owner chooses the location", async () => {
      getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ role: "member" }));
      state.connections = [google(null)];
      expect((await summary()).body.chooseGoogleLocation).toBeNull();
      expect(state.calls).not.toContain("socialConnection.findFirst");
    });
  });

  describe("problemsLast7Days", () => {
    it("counts a failed job 6 days old but not one 8 days old", async () => {
      state.jobs = [
        job({ status: "failed", createdAt: ago(6), updatedAt: ago(6) }),
        job({ status: "failed", createdAt: ago(8), updatedAt: ago(8) }),
      ];
      expect((await summary()).body.problemsLast7Days).toBe(1);
    });

    it("counts a completed job with one failed result", async () => {
      state.jobs = [
        job({ status: "completed", results: [{ status: "success" }, { status: "failed" }] }),
        job({ status: "completed", results: [{ status: "success" }] }),
      ];
      expect((await summary()).body.problemsLast7Days).toBe(1);
    });

    it("never counts a cancelled job, even with a failed result", async () => {
      state.jobs = [job({ status: "cancelled", results: [{ status: "failed" }] })];
      expect((await summary()).body.problemsLast7Days).toBe(0);
    });

    it("never counts another workspace's failed posts", async () => {
      state.jobs = [
        job({ workspaceId: "ws-other", status: "failed" }),
        job({ workspaceId: "ws-other", status: "completed", results: [{ status: "failed" }] }),
      ];
      expect((await summary()).body.problemsLast7Days).toBe(0);
    });

    // R3-client-journey L1: a Feed and Story post is one post to the owner.
    it("counts a Feed and Story pair that failed once", async () => {
      state.jobs = [
        job({ id: "feed-1", status: "failed" }),
        job({ status: "failed", storyOfPostJobId: "feed-1" }),
        job({ status: "failed" }),
      ];
      expect((await summary()).body.problemsLast7Days).toBe(2);
    });

    it("counts a failed Story whose feed post went out as the one problem it is", async () => {
      state.jobs = [
        job({ id: "feed-1", status: "completed", results: [{ status: "success" }] }),
        job({ status: "failed", storyOfPostJobId: "feed-1" }),
      ];
      expect((await summary()).body.problemsLast7Days).toBe(1);
    });
  });

  describe("awaitingYourApproval", () => {
    const pending = { submittedForApprovalAt: ago(1), approvedAt: null };

    it("counts held drafts and undecided scheduled rows for an owner", async () => {
      state.jobs = [
        job({ status: "draft", ...pending }),
        job({ status: "scheduled", scheduledFor: ahead(5), ...pending }),
        job({ status: "draft", submittedForApprovalAt: ago(1), approvedAt: ago(1) }),
        job({ status: "cancelled", ...pending }),
        job({ status: "completed", ...pending }),
        job({ status: "draft" }),
        job({ workspaceId: "ws-other", status: "draft", ...pending }),
      ];
      expect((await summary()).body.awaitingYourApproval).toBe(2);
    });

    // R3-client-journey M1: the Queue shows a held pair as one card, so it is one post here too.
    it("counts a held Feed and Story pair once", async () => {
      state.jobs = [
        job({ id: "feed-1", status: "draft", ...pending }),
        job({ status: "draft", storyOfPostJobId: "feed-1", ...pending }),
      ];
      expect((await summary()).body.awaitingYourApproval).toBe(1);
    });

    it("is null for a member", async () => {
      getWorkspaceContextMock.mockResolvedValue(makeWorkspaceContext({ role: "member" }));
      state.jobs = [job({ status: "draft", ...pending })];
      expect((await summary()).body.awaitingYourApproval).toBeNull();
    });
  });

  describe("clientChangesRequested", () => {
    it("counts drafts and scheduled posts a client asked to change, in this workspace only", async () => {
      state.jobs = [
        job({ status: "draft", clientChangeRequestedAt: ago(1) }),
        job({ status: "scheduled", scheduledFor: ahead(3), clientChangeRequestedAt: ago(1) }),
        job({ status: "cancelled", clientChangeRequestedAt: ago(1) }),
        job({ status: "completed", clientChangeRequestedAt: ago(1) }),
        job({ status: "draft" }),
        job({ workspaceId: "ws-other", status: "draft", clientChangeRequestedAt: ago(1) }),
      ];
      expect((await summary()).body.clientChangesRequested).toBe(2);
    });

    // R2-client-journey L1: a client's change request on a Feed and Story post
    // marks both halves; it is one post to the owner.
    it("counts a Feed and Story pair the client marked once", async () => {
      const feed = job({ id: "feed-1", status: "scheduled", scheduledFor: ahead(3), clientChangeRequestedAt: ago(1) });
      state.jobs = [
        feed,
        job({ status: "scheduled", scheduledFor: ahead(3), clientChangeRequestedAt: ago(1), storyOfPostJobId: "feed-1" }),
        job({ status: "draft", clientChangeRequestedAt: ago(1) }),
      ];
      expect((await summary()).body.clientChangesRequested).toBe(2);
    });

    it("still counts a marked Story whose feed half is not marked, cancelled or gone", async () => {
      state.jobs = [
        job({ id: "feed-1", status: "scheduled", scheduledFor: ahead(3) }),
        job({ status: "scheduled", scheduledFor: ahead(3), clientChangeRequestedAt: ago(1), storyOfPostJobId: "feed-1" }),
        job({ id: "feed-2", status: "cancelled", clientChangeRequestedAt: ago(1) }),
        job({ status: "draft", clientChangeRequestedAt: ago(1), storyOfPostJobId: "feed-2" }),
        job({ status: "draft", clientChangeRequestedAt: ago(1), storyOfPostJobId: "feed-gone" }),
      ];
      expect((await summary()).body.clientChangesRequested).toBe(3);
    });

    it("does not count another workspace's feed job as the pair", async () => {
      state.jobs = [
        job({ id: "feed-x", workspaceId: "ws-other", status: "draft", clientChangeRequestedAt: ago(1) }),
        job({ status: "draft", clientChangeRequestedAt: ago(1), storyOfPostJobId: "feed-x" }),
      ];
      expect((await summary()).body.clientChangesRequested).toBe(1);
    });
  });

  describe("nextScheduled", () => {
    it("is the earliest future scheduled post, skipping drafts, past times, cancelled and awaiting approval", async () => {
      state.jobs = [
        job({ status: "draft", scheduledFor: ahead(1) }),
        job({ status: "scheduled", scheduledFor: new Date(NOW.getTime() - 60_000) }),
        job({ status: "cancelled", scheduledFor: ahead(2) }),
        job({ status: "scheduled", scheduledFor: ahead(3), submittedForApprovalAt: ago(1), approvedAt: null }),
        job({ workspaceId: "ws-other", status: "scheduled", scheduledFor: ahead(4) }),
        job({
          status: "scheduled",
          scheduledFor: ahead(10),
          publishMetadata: { targetPlatforms: ["instagram", "facebook"] },
        }),
        job({
          status: "scheduled",
          scheduledFor: ahead(6),
          submittedForApprovalAt: ago(2),
          approvedAt: ago(1),
          publishMetadata: { targetPlatforms: ["instagram", "facebook", "linkedin"] },
        }),
      ];
      expect((await summary()).body.nextScheduled).toEqual({
        scheduledFor: ahead(6).toISOString(),
        platformCount: 3,
      });
    });

    it("counts the workspace's connections when the post has no chosen platforms", async () => {
      state.connections = [
        { workspaceId: "ws-1", platform: "instagram" },
        { workspaceId: "ws-1", platform: "facebook" },
        { workspaceId: "ws-other", platform: "linkedin" },
      ];
      state.jobs = [job({ status: "scheduled", scheduledFor: ahead(2) })];
      expect((await summary()).body.nextScheduled).toEqual({
        scheduledFor: ahead(2).toISOString(),
        platformCount: 2,
      });
    });

    it("counts the feed row's platforms for a Feed and Story pair, even when the Story row is listed first", async () => {
      const feed = job({
        status: "scheduled",
        scheduledFor: ahead(2),
        publishMetadata: { targetPlatforms: ["instagram", "facebook", "linkedin", "x"] },
      });
      const story = job({
        status: "scheduled",
        scheduledFor: ahead(2),
        storyOfPostJobId: feed.id,
        publishMetadata: { targetPlatforms: ["instagram"] },
      });
      state.jobs = [story, feed];
      expect((await summary()).body.nextScheduled).toEqual({
        scheduledFor: ahead(2).toISOString(),
        platformCount: 4,
      });
    });

    it("sends no caption text or ids", async () => {
      state.jobs = [job({ status: "scheduled", scheduledFor: ahead(2), publishMetadata: { targetPlatforms: ["x"] } })];
      const { body } = await summary();
      const text = JSON.stringify(body);
      expect(text).not.toContain("secret caption");
      expect(text).not.toContain("job-");
      expect(text).not.toContain("ws-1");
    });
  });
});

// R82-OP: Inngest cannot report that Inngest is dead. When the dashboard sees a
// post still scheduled more than 30 minutes after its time, the operator is
// told, after the response, at most once an hour, with one cheap read.
describe("GET /api/dashboard/summary - a post overdue tells the operator", () => {
  const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

  it("a post 31 minutes overdue and still scheduled: the operator is told after the response, with the workspace id", async () => {
    state.jobs = [job({ status: "scheduled", scheduledFor: minutesAgo(31) })];

    const { status } = await summary();
    expect(status).toBe(200);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
    expect(afterMock).toHaveBeenCalledTimes(1);

    await runAfter();
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, , lines] = notifyOperatorMock.mock.calls[0] as [string, string, string[]];
    expect(kind).toBe("scanner-overdue");
    expect(lines.join(" ")).toContain("ws-1");
    expect(lines.join(" ")).not.toContain("secret caption");
  });

  it("a post 10 minutes past its time is the scanner's normal wait: nobody is told", async () => {
    state.jobs = [job({ status: "scheduled", scheduledFor: minutesAgo(10) })];
    await summary();
    await runAfter();
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("a post held for approval is never due: nobody is told", async () => {
    state.jobs = [job({ status: "scheduled", scheduledFor: minutesAgo(90), submittedForApprovalAt: minutesAgo(120) })];
    await summary();
    await runAfter();
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("within the hour of a notice it reads nothing more", async () => {
    recentlySentMock.mockReturnValue(true);
    state.jobs = [job({ status: "scheduled", scheduledFor: minutesAgo(31) })];
    await summary();
    const before = state.calls.length;
    await runAfter();
    expect(state.calls.length).toBe(before);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("one read at most, and a failing read or notice never fails the response", async () => {
    state.jobs = [job({ status: "scheduled", scheduledFor: minutesAgo(31) })];
    notifyOperatorMock.mockRejectedValue(new Error("down"));
    const { status } = await summary();
    expect(status).toBe(200);
    const before = state.calls.filter((call) => call === "postJob.findFirst").length;
    await expect(runAfter()).resolves.toBeUndefined();
    expect(state.calls.filter((call) => call === "postJob.findFirst").length).toBe(before + 1);
  });
});

// R109-G item 2: a person in several workspaces learns on this dashboard that
// another needs them, by the all-workspaces page's rule and query.
describe("GET /api/dashboard/summary - the person's other workspaces", () => {
  const entry = (workspaceId: string, needsAttention: boolean) => ({ workspaceId, needsAttention });

  it("counts the other workspaces that need attention, never this one, and names this one", async () => {
    state.memberships = 3;
    overviewMock.mockResolvedValue([entry("ws-1", true), entry("ws-12", true), entry("ws-7", false)]);

    const { status, body } = await summary();

    expect(status).toBe(200);
    expect(body.otherWorkspaces).toEqual({ workspaceName: "Acme", needingAttention: 1 });
    expect(overviewMock).toHaveBeenCalledWith("user-1", NOW);
  });

  it("answers 0 when none of the others needs attention", async () => {
    state.memberships = 2;
    overviewMock.mockResolvedValue([entry("ws-1", false), entry("ws-2", false)]);

    expect((await summary()).body.otherWorkspaces).toEqual({ workspaceName: "Acme", needingAttention: 0 });
  });

  it("runs no overview for a person with one workspace: one count only", async () => {
    const { body } = await summary();

    expect(body.otherWorkspaces).toBeNull();
    expect(overviewMock).not.toHaveBeenCalled();
    expect(state.calls.filter((call) => call === "workspaceMember.count")).toHaveLength(1);
  });

  it("still answers this workspace's counts when the overview fails", async () => {
    state.memberships = 2;
    overviewMock.mockRejectedValue(new Error("db down"));

    const { status, body } = await summary();

    expect(status).toBe(200);
    expect(body.otherWorkspaces).toBeNull();
    expect(body.problemsLast7Days).toBe(0);
  });
});

describe("GET /api/dashboard/summary: review reminders", () => {
  it("sends how many customers to remind", async () => {
    state.reminders = 3;
    expect((await summary()).body.reviewReminders).toBe(3);
  });

  it("a failed count leaves the field out and never the other counts", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    state.reminders = new Error("down");
    const { status, body } = await summary();
    expect(status).toBe(200);
    expect(body).not.toHaveProperty("reviewReminders");
    expect(body.problemsLast7Days).toBe(0);
    error.mockRestore();
  });
});
