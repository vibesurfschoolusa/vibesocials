import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// vitest hoists vi.mock above imports. The DB and the transport are mocked;
// the email BUILDER stays real so the assertions see the actual subject/body.
const { memberFindManyMock, sendEmailMock, rateLimitUpsertMock, rateLimitDeleteManyMock, postJobFindFirstMock, postJobFindUniqueMock } = vi.hoisted(() => ({
  postJobFindFirstMock: vi.fn(),
  postJobFindUniqueMock: vi.fn(),
  rateLimitDeleteManyMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  sendEmailMock: vi.fn(),
  rateLimitUpsertMock: vi.fn(),
}));

// The real limiter (lib/rateLimit.ts) runs on this in-memory store of its rows.
vi.mock("@/lib/db", () => ({
  prisma: {
    workspaceMember: { findMany: memberFindManyMock },
    postJob: { findFirst: postJobFindFirstMock, findUnique: postJobFindUniqueMock },
    rateLimitEntry: { upsert: rateLimitUpsertMock, deleteMany: rateLimitDeleteManyMock },
  },
}));
vi.mock("@/server/notifications/email", () => ({ sendEmail: sendEmailMock }));

import { notifyOwnersOfApprovalRequest } from "./approvalRequested";

const PARAMS = {
  workspaceId: "ws-1",
  workspaceName: "Acme",
  submitter: { id: "member-1", name: "Sam", email: "sam@example.com" },
  caption: "Sunset session this Friday",
  platformCaptions: null,
  held: { feedPostJobId: "post-1" },
};

// R74: the posts in the database, read through a small evaluator of the
// where-clause shapes the code sends. A `not` or an equality never matches a
// NULL column, as in SQL, so a filter that forgets the NULL rows fails here.
type Row = {
  id: string;
  workspaceId: string;
  userId: string;
  status: string;
  submittedForApprovalAt: Date | null;
  approvedAt: Date | null;
  storyOfPostJobId: string | null;
  seriesId: string | null;
};
const postRows: Row[] = [];
const waitingPost = (id: string, overrides: Partial<Row> = {}): Row => ({
  id,
  workspaceId: "ws-1",
  userId: "member-1",
  status: "draft",
  // Submitted "now" (the test's clock): the R74 check counts only posts held inside the email window.
  submittedForApprovalAt: new Date(),
  approvedAt: null,
  storyOfPostJobId: null,
  seriesId: null,
  ...overrides,
});
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "AND") return (condition as Record<string, unknown>[]).every((part) => matches(row, part));
    if (key === "OR") return (condition as Record<string, unknown>[]).some((part) => matches(row, part));
    if (key === "NOT") {
      const parts = Array.isArray(condition) ? condition : [condition];
      return parts.every((part) => !matches(row, part as Record<string, unknown>));
    }
    const value = row[key];
    if (condition === null) return value === null;
    if (typeof condition === "object" && !(condition instanceof Date)) {
      const filter = condition as { in?: unknown[]; not?: unknown; gte?: Date };
      if (filter.gte) return value instanceof Date && value.getTime() >= filter.gte.getTime();
      if (filter.in) return value !== null && filter.in.includes(value);
      if ("not" in filter) return filter.not === null ? value !== null : value !== null && value !== filter.not;
      throw new Error(`unhandled filter on ${key}`);
    }
    return value !== null && value === condition;
  });
}

const ORIGINAL_NEXTAUTH_URL = process.env.NEXTAUTH_URL;

const rateLimitRows = new Map<string, number>();

beforeEach(() => {
  rateLimitRows.clear();
  rateLimitUpsertMock.mockReset();
  rateLimitUpsertMock.mockImplementation(async ({ where }: { where: { key: string } }) => {
    const count = (rateLimitRows.get(where.key) ?? 0) + 1;
    rateLimitRows.set(where.key, count);
    return { key: where.key, count };
  });
  rateLimitDeleteManyMock.mockReset();
  rateLimitDeleteManyMock.mockImplementation(async ({ where }: { where: { key?: string } }) => ({
    count: where.key !== undefined && rateLimitRows.delete(where.key) ? 1 : 0,
  }));
  memberFindManyMock.mockReset();
  sendEmailMock.mockReset();
  postRows.length = 0;
  postJobFindUniqueMock.mockReset();
  postJobFindUniqueMock.mockResolvedValue({ publishMetadata: null, mediaItem: null, media: [] });
  postJobFindFirstMock.mockReset();
  postJobFindFirstMock.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
    const row = postRows.find((candidate) => matches(candidate, where));
    return row ? { id: row.id } : null;
  });
  memberFindManyMock.mockResolvedValue([
    { user: { id: "owner-1", email: "owner1@example.com" } },
    { user: { id: "owner-2", email: "owner2@example.com" } },
  ]);
  sendEmailMock.mockResolvedValue(true);
  process.env.NEXTAUTH_URL = "https://vibesocials.wtf";
});

afterEach(() => {
  if (ORIGINAL_NEXTAUTH_URL === undefined) delete process.env.NEXTAUTH_URL;
  else process.env.NEXTAUTH_URL = ORIGINAL_NEXTAUTH_URL;
});

describe("notifyOwnersOfApprovalRequest", () => {
  it("looks up the workspace's OWNERS only, never the submitter", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(memberFindManyMock).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", role: "owner", userId: { not: "member-1" } },
      select: { user: { select: { id: true, email: true, timeZone: true } } },
    });
  });

  it("emails every owner the approval-requested email", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual([
      "owner1@example.com",
      "owner2@example.com",
    ]);
    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.subject).toBe("A post needs your approval in Acme");
    expect(sent.html).toContain("Sam");
    expect(sent.html).toContain("Sunset session this Friday");
    expect(sent.html).toContain("https://vibesocials.wtf/go?w=ws-1&amp;to=%2Fqueue");
  });

  it("puts the per-platform captions in the email body, HTML-escaped (2026-11-01 audit, M1)", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      platformCaptions: { linkedin: "Hidden <b>text</b>" },
    });

    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.html).toContain("Platform-specific captions");
    expect(sent.html).toContain("LinkedIn");
    expect(sent.html).toContain("Hidden &lt;b&gt;text&lt;/b&gt;");
    expect(sent.html).not.toContain("<b>text</b>");
  });

  it("adds no per-platform section when the post has none", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("Platform-specific captions");
  });

  // R15-new-customer L3: the readers are owners, so the one person label
  // (personLabel) gives them the full address, as the Team card shows it.
  it("names a nameless submitter by their full address, as owners see them on the Team card", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      submitter: { id: "member-1", name: null, email: "sam.lee@example.com" },
    });

    const sent = sendEmailMock.mock.calls[0][0];
    expect(sent.html).toContain("sam.lee@example.com");
  });

  it("treats a blank name as no name", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      submitter: { id: "member-1", name: "  ", email: "info@agency.example" },
    });

    expect(sendEmailMock.mock.calls[0][0].html).toContain("info@agency.example");
  });

  it("renders without a link when NEXTAUTH_URL isn't configured", async () => {
    delete process.env.NEXTAUTH_URL;

    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock.mock.calls[0][0].html).not.toContain("<a ");
  });

  it("sends nothing when the workspace has no other owner", async () => {
    memberFindManyMock.mockResolvedValue([]);

    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(sendEmailMock).not.toHaveBeenCalled();
  });

  it("never throws — a lookup failure must not fail the submitter's request", async () => {
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    memberFindManyMock.mockRejectedValue(new Error("db down"));

    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();

    expect(sendEmailMock).not.toHaveBeenCalled();
    expect(consoleSpy).toHaveBeenCalled();
    consoleSpy.mockRestore();
  });
});

describe("notifyOwnersOfApprovalRequest - a series", () => {
  it("passes the series to the email: one email that says the post repeats", async () => {
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      series: {
        count: 3,
        first: new Date("2026-11-12T09:00:00.000Z"),
        last: new Date("2026-11-26T09:00:00.000Z"),
      },
    });

    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(sendEmailMock.mock.calls[0][0].html).toContain("This post repeats: 3 posts from");
  });

  it("writes each owner's days in that owner's own time zone (F4)", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { id: "owner-1", email: "owner1@example.com", timeZone: "Europe/Berlin" } },
      { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } },
    ]);
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      series: {
        count: 2,
        first: new Date("2026-11-12T23:30:00.000Z"),
        last: new Date("2026-11-19T23:30:00.000Z"),
      },
    });

    const [berlin, unknown] = sendEmailMock.mock.calls.map((call) => call[0].html as string);
    expect(berlin).toContain("from Friday, November 13, 2026 to Friday, November 20, 2026.");
    expect(unknown).toContain("from Thursday, November 12, 2026 (UTC) to Thursday, November 19, 2026 (UTC).");
  });
});

describe("notifyOwnersOfApprovalRequest - Feed and Story (Q1)", () => {
  it("passes the Story platforms to the email", async () => {
    await notifyOwnersOfApprovalRequest({ ...PARAMS, alsoAsStory: ["instagram"] });
    expect(sendEmailMock.mock.calls[0][0].html).toContain("This post also goes out as a Story on Instagram.");
  });
});

// R73: a member's Add many under "Require approval" sends one request per row,
// so 20 rows were 20 emails to each owner. At most one per owner, per
// submitter, per workspace, per 10 minutes; the Queue shows the rest.
describe("notifyOwnersOfApprovalRequest - at most one email per 10 minutes", () => {
  const OWNER = { user: { id: "owner-1", email: "owner1@example.com", timeZone: null } };
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    memberFindManyMock.mockResolvedValue([OWNER]);
    // R74: an earlier post of this member still waits, so a taken slot skips.
    postRows.push(waitingPost("post-0"));
  });
  afterEach(() => vi.useRealTimers());

  it("the first request sends", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("a second request within the window sends nothing, and is no error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:09:00Z");
    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(logged).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("another submitter, or another workspace, still sends", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest({ ...PARAMS, submitter: { id: "member-2", name: "Kai", email: "kai@example.com" } });
    await notifyOwnersOfApprovalRequest({ ...PARAMS, workspaceId: "ws-2", workspaceName: "Other" });
    expect(sendEmailMock).toHaveBeenCalledTimes(3);
  });

  it("each owner is counted on their own", async () => {
    memberFindManyMock.mockResolvedValue([OWNER, { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } }]);
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["owner1@example.com", "owner2@example.com"]);
  });

  it("after the window it sends again", async () => {
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:10:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("a limiter that fails still sends (fail open)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    rateLimitUpsertMock.mockRejectedValue(new Error("store down"));
    at("2026-12-03T10:00:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });
});

// R73 review: the slot is spent only by an email that went. sendEmail answers
// false (it doesn't throw) when Resend refuses or fails, and a failed first
// email must not silence that member's next posts for 10 minutes.
describe("notifyOwnersOfApprovalRequest - only a sent email uses the 10 minutes", () => {
  const OWNER = { user: { id: "owner-1", email: "owner1@example.com", timeZone: null } };
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    at("2026-12-03T10:00:00Z");
    memberFindManyMock.mockResolvedValue([OWNER]);
    // R74: an earlier post of this member still waits, so a taken slot skips.
    postRows.push(waitingPost("post-0"));
  });
  afterEach(() => vi.useRealTimers());

  it("a first send that answered false: the next post within the window sends", async () => {
    sendEmailMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("a first send that threw: the next post within the window sends", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    sendEmailMock.mockRejectedValueOnce(new Error("socket hang up")).mockResolvedValue(true);
    await expect(notifyOwnersOfApprovalRequest(PARAMS)).resolves.toBeUndefined();
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });

  it("a first send that went: the next post within the window is skipped", async () => {
    sendEmailMock.mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("a limiter that can't be read still sends", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    rateLimitUpsertMock.mockRejectedValue(new Error("store down"));
    sendEmailMock.mockResolvedValue(true);
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("two owners, one failing: only the failing owner's slot is free again", async () => {
    memberFindManyMock.mockResolvedValue([OWNER, { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } }]);
    sendEmailMock.mockImplementation(async (email: { to: string }) => email.to !== "owner2@example.com");
    await notifyOwnersOfApprovalRequest(PARAMS);
    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue(true);
    at("2026-12-03T10:05:00Z");
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["owner2@example.com"]);
  });
});

// R74: the slot folds an Add many burst into one email, but only while the
// owner still has something of this member's to decide. Post A at 10:01,
// approved at 10:03, post B at 10:06: B must be emailed, or a held post with a
// time later today can pass unseen.
describe("notifyOwnersOfApprovalRequest - a taken slot skips only while another post waits", () => {
  const OWNER = { user: { id: "owner-1", email: "owner1@example.com", timeZone: null } };
  const OWNER_2 = { user: { id: "owner-2", email: "owner2@example.com", timeZone: null } };
  const at = (iso: string) => vi.setSystemTime(Date.parse(iso));
  const postA = { ...PARAMS, held: { feedPostJobId: "post-a" } };
  const postB = { ...PARAMS, held: { feedPostJobId: "post-b" } };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    memberFindManyMock.mockResolvedValue([OWNER]);
  });
  afterEach(() => vi.useRealTimers());

  /** Post A held and emailed at 10:01; post B held now, at 10:06. */
  async function emailAThenHoldB(postA_row: Row | null) {
    at("2026-12-03T10:01:00Z");
    if (postA_row) postRows.push(postA_row);
    await notifyOwnersOfApprovalRequest(postA);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    postRows.push(waitingPost("post-b"));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
  }

  it("1. a free slot sends, without reading the posts", async () => {
    at("2026-12-03T10:01:00Z");
    await notifyOwnersOfApprovalRequest(postA);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
    expect(postJobFindFirstMock).not.toHaveBeenCalled();
  });

  it("2. a taken slot while another post of this member waits is skipped (Add many rows 2..20)", async () => {
    await emailAThenHoldB(waitingPost("post-a"));
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  // R74 review: a post the owner has left undecided for days is not "the burst
  // this email already announced"; only posts held inside the window fold.
  it("2b. an old undecided post of this member does not silence the email", async () => {
    postRows.push(waitingPost("post-old", { submittedForApprovalAt: new Date("2026-11-30T09:00:00Z") }));
    await emailAThenHoldB({ ...waitingPost("post-a"), approvedAt: new Date("2026-12-03T10:03:00Z") });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("2. the query is scoped to the workspace and this member", async () => {
    await emailAThenHoldB(waitingPost("post-a"));
    const where = postJobFindFirstMock.mock.calls[0][0].where;
    expect(where).toMatchObject({
      workspaceId: "ws-1",
      userId: "member-1",
      status: { in: ["draft", "scheduled"] },
      submittedForApprovalAt: { gte: new Date(Date.parse("2026-12-03T10:06:00Z") - 10 * 60 * 1000) },
      approvedAt: null,
    });
  });

  it("3. a taken slot whose earlier post was approved sends", async () => {
    await emailAThenHoldB(waitingPost("post-a", { approvedAt: new Date("2026-12-03T10:03:00Z"), status: "scheduled" }));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("4. a taken slot whose earlier post was rejected or withdrawn (cancelled) sends", async () => {
    await emailAThenHoldB(waitingPost("post-a", { status: "cancelled" }));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("4. an earlier post that was withdrawn back to a plain draft does not count", async () => {
    await emailAThenHoldB(waitingPost("post-a", { submittedForApprovalAt: null }));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("5. only another member's post waiting: sends", async () => {
    await emailAThenHoldB(waitingPost("post-a", { userId: "member-2" }));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("6. the same person's post waiting in another workspace: sends", async () => {
    await emailAThenHoldB(waitingPost("post-a", { workspaceId: "ws-2" }));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("7. a repeating series held in one call is one email", async () => {
    at("2026-12-03T10:01:00Z");
    for (const id of ["s-1", "s-2", "s-3"]) postRows.push(waitingPost(id, { seriesId: "series-1" }));
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      held: { feedPostJobId: "s-1", seriesId: "series-1" },
      series: { count: 3, first: new Date("2026-12-04T09:00:00Z"), last: new Date("2026-12-18T09:00:00Z") },
    });
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("7. a series held after a decided post: its own other posts are not another post, so it sends", async () => {
    at("2026-12-03T10:01:00Z");
    postRows.push(waitingPost("post-a", { status: "cancelled" }));
    await notifyOwnersOfApprovalRequest(postA);
    for (const id of ["s-1", "s-2", "s-3"]) postRows.push(waitingPost(id, { seriesId: "series-1" }));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest({
      ...PARAMS,
      held: { feedPostJobId: "s-1", seriesId: "series-1" },
      series: { count: 3, first: new Date("2026-12-04T09:00:00Z"), last: new Date("2026-12-18T09:00:00Z") },
    });
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("7. a series of this member still waiting keeps a later post's email skipped", async () => {
    at("2026-12-03T10:01:00Z");
    for (const id of ["s-1", "s-2"]) postRows.push(waitingPost(id, { seriesId: "series-1" }));
    await notifyOwnersOfApprovalRequest({ ...PARAMS, held: { feedPostJobId: "s-1", seriesId: "series-1" } });
    postRows.push(waitingPost("post-b"));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("8. a Feed and Story pair is one post: its own Story half is not another post", async () => {
    at("2026-12-03T10:01:00Z");
    postRows.push(waitingPost("post-a", { status: "cancelled" }));
    await notifyOwnersOfApprovalRequest(postA);
    postRows.push(waitingPost("post-b"), waitingPost("post-b-story", { storyOfPostJobId: "post-b" }));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
  });

  it("8. the Story half of an earlier post of this member, still waiting, is another post still waiting counts as another post", async () => {
    at("2026-12-03T10:01:00Z");
    postRows.push(waitingPost("post-a-story", { storyOfPostJobId: "post-a" }));
    await notifyOwnersOfApprovalRequest(postA);
    postRows.push(waitingPost("post-b"));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
    expect(sendEmailMock).toHaveBeenCalledTimes(1);
  });

  it("9. a query that throws sends (fail open)", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    postJobFindFirstMock.mockRejectedValue(new Error("db down"));
    await emailAThenHoldB(waitingPost("post-a"));
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    logged.mockRestore();
    warned.mockRestore();
  });

  it("10. a failed send still frees the slot", async () => {
    sendEmailMock.mockResolvedValueOnce(false).mockResolvedValue(true);
    at("2026-12-03T10:01:00Z");
    postRows.push(waitingPost("post-a"));
    await notifyOwnersOfApprovalRequest(postA);
    postRows.push(waitingPost("post-b"));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(postJobFindFirstMock).not.toHaveBeenCalled();
  });

  it("10. two owners are judged separately: a free slot sends while a taken one is skipped", async () => {
    memberFindManyMock.mockResolvedValue([OWNER, OWNER_2]);
    sendEmailMock.mockImplementation(async (email: { to: string }) => email.to !== "owner2@example.com");
    at("2026-12-03T10:01:00Z");
    postRows.push(waitingPost("post-a"));
    await notifyOwnersOfApprovalRequest(postA);
    sendEmailMock.mockClear();
    sendEmailMock.mockResolvedValue(true);
    postRows.push(waitingPost("post-b"));
    at("2026-12-03T10:06:00Z");
    await notifyOwnersOfApprovalRequest(postB);
    expect(sendEmailMock.mock.calls.map((call) => call[0].to)).toEqual(["owner2@example.com"]);
  });
});

// Red team follow-up 2026-12-24: the email shows what else publishes with the post.
describe("the Google post's details and photo descriptions", () => {
  const html = () => sendEmailMock.mock.calls[0][0].html as string;

  it("lists them, escaped, with the address as text, before the promise to wait", async () => {
    postJobFindUniqueMock.mockResolvedValue({
      publishMetadata: {
        googleBusinessProfile: {
          postType: "event",
          button: { type: "BOOK", url: "https://example.com/book?a=1&b=2" },
          event: { title: "Open <b>day</b>", startDate: "2026-12-24", endDate: "2026-12-24" },
        },
      },
      mediaItem: { mimeType: "image/jpeg", altText: "A <dog>." },
      media: [],
    });

    await notifyOwnersOfApprovalRequest(PARAMS);

    expect(postJobFindUniqueMock).toHaveBeenCalledTimes(1);
    expect(postJobFindUniqueMock.mock.calls[0][0].where).toEqual({ id: "post-1", workspaceId: "ws-1" });
    expect(html()).toContain("<strong>Book button opens:</strong> https://example.com/book?a=1&amp;b=2</li>");
    expect(html()).toContain("<strong>Event:</strong> Open &lt;b&gt;day&lt;/b&gt;</li>");
    expect(html()).toContain("<strong>Photo description:</strong> A &lt;dog&gt;.</li>");
    expect(html()).not.toContain('href="https://example.com');
    expect(html().indexOf("Book button opens")).toBeLessThan(html().indexOf("It will not publish until you approve it."));
  });

  it("names each photo of several", async () => {
    postJobFindUniqueMock.mockResolvedValue({
      publishMetadata: null,
      mediaItem: { mimeType: "image/jpeg", altText: "First." },
      media: [
        { mediaItem: { mimeType: "image/jpeg", altText: "First." } },
        { mediaItem: { mimeType: "image/jpeg", altText: "Second." } },
      ],
    });
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(html()).toContain("<strong>Photo 2 description:</strong> Second.</li>");
  });

  it("adds nothing for a post with neither", async () => {
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(html()).not.toContain("Also in this post");
  });

  it("names the workspace's default Google button, which is added at publish time", async () => {
    postJobFindUniqueMock.mockResolvedValue({
      publishMetadata: { targetPlatforms: ["google_business_profile"] },
      mediaItem: null,
      media: [],
      workspace: {
        googleButtonType: "BOOK",
        googleButtonUrl: "https://example.com/book",
        companyWebsite: null,
        trackWebsiteLinks: false,
      },
    });
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(html()).toContain("<strong>Book button opens:</strong> https://example.com/book");
  });

  it("still sends when they can't be read, and says to check the Queue", async () => {
    postJobFindUniqueMock.mockRejectedValue(new Error("db down"));
    await notifyOwnersOfApprovalRequest(PARAMS);
    expect(sendEmailMock).toHaveBeenCalledTimes(2);
    expect(html()).toContain("Check its links and photo descriptions in the Queue");
  });
});
