import { describe, expect, it, vi } from "vitest";

import {
  CLIENT_APPROVAL_WITHDRAWN,
  CLIENT_APPROVED_SCHEDULED,
  editApprovalEffect,
  footerChangesPublishedText,
  heldPostCount,
  holdForApprovalData,
  holdMembersScheduledPosts,
  notifyOwnersOfHeldPosts,
  reviewCardShowsFooter,
  UNAPPROVED_DATA,
  withdrawClientApprovalsShowingFooter,
  type HeldPost,
} from "./approval";

/**
 * R111-A: turning approval on (or making an owner a member while it is on)
 * holds the scheduled posts nobody approved, exactly as a new member post is
 * held. The fake database below applies the helper's own where clauses to
 * rows, so each case reads as "this row was held" or "this row was not".
 */

type Row = {
  id: string;
  workspaceId: string;
  userId: string;
  status: string;
  scheduledFor: Date | null;
  submittedForApprovalAt: Date | null;
  approvedAt: Date | null;
  approvedByUserId: string | null;
  storyOfPostJobId: string | null;
  seriesId: string | null;
  baseCaption: string | null;
  perPlatformOverrides: unknown;
  publishMetadata: unknown;
  mediaItem: null;
};

type Member = { workspaceId: string; userId: string; role: "owner" | "member" };

function same(value: unknown, expected: unknown): boolean {
  if (expected === null) return value === null;
  if (expected instanceof Date) return value instanceof Date && value.getTime() === expected.getTime();
  if (typeof expected === "object") {
    const condition = expected as { in?: unknown[]; not?: unknown };
    if ("in" in condition) return (condition.in ?? []).includes(value);
    if ("not" in condition) return !same(value, condition.not);
  }
  return value === expected;
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, expected]) => {
    if (key === "OR") return (expected as Record<string, unknown>[]).some((branch) => matches(row, branch));
    if (key === "AND") return (expected as Record<string, unknown>[]).every((branch) => matches(row, branch));
    return same(row[key], expected);
  });
}

function fakeDb(rows: Row[], members: Member[]) {
  return {
    workspaceMember: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        members.filter((m) => matches(m, where)).map((m) => ({ userId: m.userId })),
      ),
    },
    postJob: {
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const hit = rows.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      }),
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        rows
          .filter((row) => matches(row, where))
          .sort((a, b) => (a.scheduledFor?.getTime() ?? 0) - (b.scheduledFor?.getTime() ?? 0))
          .map((row) => ({ ...row, user: { id: row.userId, name: null, email: `${row.userId}@example.com` } })),
      ),
    },
  };
}

const NOW = new Date("2026-12-05T10:00:00Z");
const LATER = new Date("2026-12-09T09:00:00Z");
const EARLIER_SUBMISSION = new Date("2026-12-01T08:00:00Z");

function row(overrides: Partial<Row> & { id: string }): Row {
  return {
    workspaceId: "ws-1",
    userId: "member-1",
    status: "scheduled",
    scheduledFor: LATER,
    submittedForApprovalAt: null,
    approvedAt: null,
    approvedByUserId: null,
    storyOfPostJobId: null,
    seriesId: null,
    baseCaption: "Surf lesson at 9",
    perPlatformOverrides: null,
    publishMetadata: null,
    mediaItem: null,
    ...overrides,
  };
}

const MEMBERS: Member[] = [
  { workspaceId: "ws-1", userId: "owner-1", role: "owner" },
  { workspaceId: "ws-1", userId: "member-1", role: "member" },
  { workspaceId: "ws-1", userId: "member-2", role: "member" },
];

const asDb = (db: ReturnType<typeof fakeDb>) => db as unknown as Parameters<typeof holdMembersScheduledPosts>[0];

describe("holdMembersScheduledPosts", () => {
  it("holds a member's scheduled post with the same marks as a new submission, keeping its time", async () => {
    const post = row({ id: "p1" });
    const held = await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post).toMatchObject({ ...holdForApprovalData(NOW), scheduledFor: LATER });
    expect(held.map((h) => h.id)).toEqual(["p1"]);
  });

  it("leaves an owner's own scheduled post alone", async () => {
    const post = row({ id: "p1", userId: "owner-1" });
    const held = await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post.status).toBe("scheduled");
    expect(post.submittedForApprovalAt).toBeNull();
    expect(held).toEqual([]);
  });

  it.each(["draft", "published", "cancelled", "in_progress", "failed"])("leaves a member's %s post alone", async (status) => {
    const post = row({ id: "p1", status });
    await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post.status).toBe(status);
    expect(post.submittedForApprovalAt).toBeNull();
  });

  it("leaves a member's post an owner already approved alone", async () => {
    const approved = new Date("2026-12-02T08:00:00Z");
    const post = row({ id: "p1", submittedForApprovalAt: EARLIER_SUBMISSION, approvedAt: approved, approvedByUserId: "owner-1" });
    await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post).toMatchObject({ status: "scheduled", approvedAt: approved, approvedByUserId: "owner-1" });
  });

  it("does not hold an already held post a second time", async () => {
    const post = row({ id: "p1", status: "draft", submittedForApprovalAt: EARLIER_SUBMISSION });
    const held = await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post.submittedForApprovalAt).toEqual(EARLIER_SUBMISSION);
    expect(held).toEqual([]);
  });

  it("leaves another workspace's posts alone", async () => {
    const post = row({ id: "p1", workspaceId: "ws-2" });
    await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(post.status).toBe("scheduled");
  });

  it("with userIds, holds only that person's posts, and only while they are a member", async () => {
    const theirs = row({ id: "p1", userId: "member-1" });
    const someoneElses = row({ id: "p2", userId: "member-2" });
    const ownerPost = row({ id: "p3", userId: "owner-1" });
    const db = fakeDb([theirs, someoneElses, ownerPost], MEMBERS);

    const held = await holdMembersScheduledPosts(asDb(db), { workspaceId: "ws-1", userIds: ["member-1", "owner-1"], now: NOW });

    expect(held.map((h) => h.id)).toEqual(["p1"]);
    expect(someoneElses.status).toBe("scheduled");
    expect(ownerPost.status).toBe("scheduled");
  });

  it("a post approved, then changed by its member while approval was off, is held when approval is turned on", async () => {
    const approved = new Date("2026-12-02T08:00:00Z");
    const post = row({ id: "p1", submittedForApprovalAt: EARLIER_SUBMISSION, approvedAt: approved, approvedByUserId: "owner-1" });
    // The member's edit, approval off: the post stays scheduled, its approval cleared.
    expect(editApprovalEffect({ role: "member", requireApproval: false, job: post as never, changesPublished: true })).toBe("unapprove");
    Object.assign(post, UNAPPROVED_DATA);
    expect(post.status).toBe("scheduled");

    const held = await holdMembersScheduledPosts(asDb(fakeDb([post], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(held.map((h) => h.id)).toEqual(["p1"]);
    expect(post).toMatchObject(holdForApprovalData(NOW));
  });

  it("holds every post of a weekly series", async () => {
    const series = Array.from({ length: 8 }, (_, i) =>
      row({ id: `s${i}`, seriesId: "series-1", scheduledFor: new Date(LATER.getTime() + i * 7 * 86_400_000) }),
    );
    const held = await holdMembersScheduledPosts(asDb(fakeDb(series, MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(held).toHaveLength(8);
    expect(series.every((post) => post.status === "draft" && post.submittedForApprovalAt === NOW)).toBe(true);
  });
});

// R112-A: a Feed and Story post is one post. When either half qualifies to be
// held, both are held together with the same marks, so a Story never
// publishes alone while its feed post waits.
describe("holdMembersScheduledPosts: a Feed and Story pair", () => {
  const APPROVED = new Date("2026-12-02T08:00:00Z");
  const approved = { submittedForApprovalAt: EARLIER_SUBMISSION, approvedAt: APPROVED, approvedByUserId: "owner-1" };
  const feed = (overrides: Partial<Row> = {}) => row({ id: "feed", ...overrides });
  const story = (overrides: Partial<Row> = {}) =>
    row({ id: "story", storyOfPostJobId: "feed", publishMetadata: { instagram: { placement: "story" } }, ...overrides });

  it("the reader's sequence: approved pair, feed approval cleared by an edit with approval off, approval on: both halves held", async () => {
    // The pair as an owner approved it.
    const feedPost = feed(approved);
    const storyPost = story(approved);
    // Approval off: the member edits only the feed post's Instagram caption.
    expect(editApprovalEffect({ role: "member", requireApproval: false, job: feedPost as never, changesPublished: true })).toBe("unapprove");
    Object.assign(feedPost, UNAPPROVED_DATA);
    // An old tab sent the edit without the pair, so the Story kept its approval.
    expect(storyPost.approvedAt).toEqual(APPROVED);

    const held = await holdMembersScheduledPosts(asDb(fakeDb([feedPost, storyPost], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(held.map((h) => h.id).sort()).toEqual(["feed", "story"]);
    expect(feedPost).toMatchObject(holdForApprovalData(NOW));
    expect(storyPost).toMatchObject(holdForApprovalData(NOW));
    // Nothing of the pair is left for the scanner to publish alone.
    expect([feedPost, storyPost].some((post) => post.status === "scheduled")).toBe(false);
    expect(heldPostCount(held)).toBe(1);
  });

  it("the Story qualifies and the feed post was approved: both halves held", async () => {
    const feedPost = feed(approved);
    const storyPost = story();

    await holdMembersScheduledPosts(asDb(fakeDb([feedPost, storyPost], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(feedPost).toMatchObject(holdForApprovalData(NOW));
    expect(storyPost).toMatchObject(holdForApprovalData(NOW));
  });

  it("a pair where neither half qualifies is untouched", async () => {
    const feedPost = feed(approved);
    const storyPost = story(approved);

    const held = await holdMembersScheduledPosts(asDb(fakeDb([feedPost, storyPost], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(held).toEqual([]);
    expect(feedPost).toMatchObject({ status: "scheduled", ...approved });
    expect(storyPost).toMatchObject({ status: "scheduled", ...approved });
  });

  it("a half already published or cancelled is left alone", async () => {
    const feedPost = feed();
    const storyPost = story({ ...approved, status: "completed" });

    await holdMembersScheduledPosts(asDb(fakeDb([feedPost, storyPost], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(feedPost.status).toBe("draft");
    expect(storyPost).toMatchObject({ status: "completed", ...approved });
  });

  it("a single post that is not a pair is unchanged by the pair rule", async () => {
    const single = row({ id: "single", ...approved });
    const feedPost = feed();
    const storyPost = story(approved);

    await holdMembersScheduledPosts(asDb(fakeDb([single, feedPost, storyPost], MEMBERS)), { workspaceId: "ws-1", now: NOW });

    expect(single).toMatchObject({ status: "scheduled", ...approved });
    expect(storyPost.status).toBe("draft");
  });

  it("the role-change path: the person's pair is held whole", async () => {
    const feedPost = feed({ userId: "member-1" });
    const storyPost = story({ userId: "member-1", ...approved });
    const someoneElses = row({ id: "other", userId: "member-2" });

    const held = await holdMembersScheduledPosts(asDb(fakeDb([feedPost, storyPost, someoneElses], MEMBERS)), {
      workspaceId: "ws-1",
      userIds: ["member-1"],
      now: NOW,
    });

    expect(held.map((h) => h.id).sort()).toEqual(["feed", "story"]);
    expect(storyPost).toMatchObject(holdForApprovalData(NOW));
    expect(someoneElses.status).toBe("scheduled");
  });
});

describe("heldPostCount", () => {
  it("counts a Feed and Story post once, as the Queue shows it", () => {
    const rows = [
      { id: "feed", storyOfPostJobId: null },
      { id: "story", storyOfPostJobId: "feed" },
      { id: "other", storyOfPostJobId: null },
    ];
    expect(heldPostCount(rows)).toBe(2);
  });

  it("counts a Story whose feed post was not held", () => {
    expect(heldPostCount([{ id: "story", storyOfPostJobId: "feed-not-held" }])).toBe(1);
  });
});

describe("notifyOwnersOfHeldPosts", () => {
  const heldRow = (overrides: Partial<Row> & { id: string }) =>
    ({
      ...row(overrides),
      status: "draft",
      submittedForApprovalAt: NOW,
      user: { id: overrides.userId ?? "member-1", name: null, email: `${overrides.userId ?? "member-1"}@example.com` },
    }) as unknown as HeldPost;

  it("sends one request per member whose posts were held, describing their earliest post", async () => {
    const notify = vi.fn(async () => {});
    const resolvePlatformCaptions = vi.fn(() => null);
    await notifyOwnersOfHeldPosts(
      { notify, resolvePlatformCaptions },
      {
        workspaceId: "ws-1",
        workspaceName: "Acme",
        held: [
          heldRow({ id: "a1", userId: "member-1", baseCaption: "First" }),
          heldRow({ id: "a2", userId: "member-1", baseCaption: "Second", scheduledFor: new Date(LATER.getTime() + 1) }),
          heldRow({ id: "b1", userId: "member-2", baseCaption: "Theirs" }),
        ],
      },
    );

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws-1",
        workspaceName: "Acme",
        submitter: { id: "member-1", name: null, email: "member-1@example.com" },
        caption: "First",
        platformCaptions: null,
        held: { feedPostJobId: "a1" },
      }),
    );
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ caption: "Theirs", held: { feedPostJobId: "b1" } }));
  });

  it("says how many posts a held series has, and names a held Story", async () => {
    const notify = vi.fn(async () => {});
    const second = new Date(LATER.getTime() + 7 * 86_400_000);
    await notifyOwnersOfHeldPosts(
      { notify, resolvePlatformCaptions: () => null },
      {
        workspaceId: "ws-1",
        workspaceName: "Acme",
        held: [
          heldRow({ id: "s1", seriesId: "series-1" }),
          heldRow({ id: "s1-story", storyOfPostJobId: "s1", publishMetadata: { instagram: { placement: "story" } } }),
          heldRow({ id: "s2", seriesId: "series-1", scheduledFor: second }),
        ],
      },
    );

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        held: { feedPostJobId: "s1", seriesId: "series-1" },
        series: { count: 2, first: LATER, last: second },
        alsoAsStory: ["instagram"],
      }),
    );
  });

  it("sends nothing when nothing was held", async () => {
    const notify = vi.fn(async () => {});
    await notifyOwnersOfHeldPosts({ notify, resolvePlatformCaptions: () => null }, { workspaceId: "ws-1", workspaceName: "Acme", held: [] });
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("footerChangesPublishedText", () => {
  const BEFORE = { companyWebsite: "vibesurf.example", defaultHashtags: "#surf", websiteLine: null };

  it("is true when the website, the Website line or the hashtags as published change", () => {
    expect(footerChangesPublishedText(BEFORE, { ...BEFORE, companyWebsite: "new.example" })).toBe(true);
    expect(footerChangesPublishedText(BEFORE, { ...BEFORE, defaultHashtags: "#waves" })).toBe(true);
    expect(footerChangesPublishedText(BEFORE, { ...BEFORE, websiteLine: "Book at" })).toBe(true);
  });

  it("is true when the tracking tags are switched on or off with a website set", () => {
    expect(footerChangesPublishedText({ ...BEFORE, trackWebsiteLinks: false }, { ...BEFORE, trackWebsiteLinks: true })).toBe(true);
    expect(footerChangesPublishedText({ ...BEFORE, trackWebsiteLinks: true }, { ...BEFORE, trackWebsiteLinks: false })).toBe(true);
  });

  it("is false when the tracking tags change with no website to tag", () => {
    const noSite = { ...BEFORE, companyWebsite: null };
    expect(footerChangesPublishedText({ ...noSite, trackWebsiteLinks: false }, { ...noSite, trackWebsiteLinks: true })).toBe(false);
  });

  it("is false when the footer publishes the same", () => {
    expect(footerChangesPublishedText(BEFORE, { ...BEFORE })).toBe(false);
    // The default wording saved as itself reads the same.
    expect(footerChangesPublishedText(BEFORE, { ...BEFORE, websiteLine: "For more info visit" })).toBe(false);
    // Without a website the Website line shows nowhere.
    expect(
      footerChangesPublishedText({ ...BEFORE, companyWebsite: null }, { ...BEFORE, companyWebsite: null, websiteLine: "Book at" }),
    ).toBe(false);
  });
});

// R111-A fix round 1: a footer change withdraws a client's approval only where
// the review card shows the footer; a Story-only post shows none.
describe("reviewCardShowsFooter", () => {
  const story = (platform: "instagram" | "facebook") => ({ [platform]: { placement: "story" } });

  it("a post with feed platforms shows the footer", () => {
    expect(reviewCardShowsFooter({ publishMetadata: { targetPlatforms: ["instagram", "x"] }, mediaItemId: "m" }, [])).toBe(true);
    expect(reviewCardShowsFooter({ publishMetadata: null, mediaItemId: "m" }, ["instagram", "x"])).toBe(true);
  });

  it("a Story-only post shows none", () => {
    expect(
      reviewCardShowsFooter({ publishMetadata: { targetPlatforms: ["instagram"], ...story("instagram") }, mediaItemId: "m" }, []),
    ).toBe(false);
  });

  it("a Story beside a feed platform still shows the footer", () => {
    expect(
      reviewCardShowsFooter(
        { publishMetadata: { targetPlatforms: ["instagram", "facebook_page"], ...story("instagram") }, mediaItemId: "m" },
        [],
      ),
    ).toBe(true);
  });

  it("without chosen platforms, reads the connected ones as the review card does", () => {
    expect(reviewCardShowsFooter({ publishMetadata: story("instagram"), mediaItemId: "m" }, ["instagram"])).toBe(false);
    expect(reviewCardShowsFooter({ publishMetadata: story("instagram"), mediaItemId: "m" }, ["instagram", "x"])).toBe(true);
  });
});

describe("withdrawClientApprovalsShowingFooter", () => {
  function db(rows: Array<{ id: string; publishMetadata: unknown; mediaItemId: string | null }>, connected: string[] = []) {
    return {
      postJob: {
        findMany: vi.fn(async () => rows),
        updateMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) => ({ count: where.id.in.length })),
      },
      socialConnection: { findMany: vi.fn(async () => connected.map((platform) => ({ platform }))) },
    };
  }

  it("withdraws a feed post's approval and keeps a Story-only post's", async () => {
    const fake = db([
      { id: "feed", publishMetadata: { targetPlatforms: ["instagram"] }, mediaItemId: "m" },
      { id: "story", publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } }, mediaItemId: "m" },
    ]);

    const count = await withdrawClientApprovalsShowingFooter(fake as never, "ws-1");

    expect(count).toBe(1);
    expect(fake.postJob.findMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws-1", ...CLIENT_APPROVED_SCHEDULED },
      select: { id: true, publishMetadata: true, mediaItemId: true },
    });
    expect(fake.postJob.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ["feed"] }, workspaceId: "ws-1", ...CLIENT_APPROVED_SCHEDULED },
      data: CLIENT_APPROVAL_WITHDRAWN,
    });
    // Every post chose its platforms: the connections are not read.
    expect(fake.socialConnection.findMany).not.toHaveBeenCalled();
  });

  it("writes nothing when only Story-only posts were approved", async () => {
    const fake = db([
      { id: "story", publishMetadata: { targetPlatforms: ["instagram"], instagram: { placement: "story" } }, mediaItemId: "m" },
    ]);

    expect(await withdrawClientApprovalsShowingFooter(fake as never, "ws-1")).toBe(0);
    expect(fake.postJob.updateMany).not.toHaveBeenCalled();
  });

  it("reads the connections for a post without chosen platforms", async () => {
    const fake = db([{ id: "p1", publishMetadata: null, mediaItemId: "m" }], ["instagram"]);

    expect(await withdrawClientApprovalsShowingFooter(fake as never, "ws-1")).toBe(1);
    expect(fake.socialConnection.findMany).toHaveBeenCalledWith({ where: { workspaceId: "ws-1" }, select: { platform: true } });
  });
});
