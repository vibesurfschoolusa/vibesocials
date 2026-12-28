import { NonRetriableError } from "inngest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PoolFile } from "./pool";

const m = vi.hoisted(() => ({
  workspaceFindUnique: vi.fn(),
  workspaceFindMany: vi.fn(),
  runFindUnique: vi.fn(),
  runFindFirst: vi.fn(),
  runFindMany: vi.fn(),
  runUpsert: vi.fn(),
  runCreate: vi.fn(),
  runUpdate: vi.fn(),
  runUpdateMany: vi.fn(),
  jobFindMany: vi.fn(),
  jobCount: vi.fn(),
  mediaFindFirst: vi.fn(),
  mediaFindMany: vi.fn(),
  mediaUpdateMany: vi.fn(),
  connFindMany: vi.fn(),
  isOwner: vi.fn(),
  quota: vi.fn(),
  llm: vi.fn(),
  loadPool: vi.fn(),
  loadFrames: vi.fn(),
  pick: vi.fn(),
  write: vi.fn(),
  recent: vi.fn(),
  book: vi.fn(),
  photoSize: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: { findUnique: m.workspaceFindUnique, findMany: m.workspaceFindMany },
    autoFillRun: {
      findUnique: m.runFindUnique,
      findFirst: m.runFindFirst,
      findMany: m.runFindMany,
      upsert: m.runUpsert,
      create: m.runCreate,
      update: m.runUpdate,
      updateMany: m.runUpdateMany,
    },
    postJob: { findMany: m.jobFindMany, count: m.jobCount },
    mediaItem: { findFirst: m.mediaFindFirst, findMany: m.mediaFindMany, updateMany: m.mediaUpdateMany },
    socialConnection: { findMany: m.connFindMany },
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: m.isOwner }));
vi.mock("@/lib/aiGuards", () => ({ checkWorkspaceAiQuota: m.quota }));
vi.mock("@/lib/llm", () => ({ resolveLlmConfig: m.llm }));
vi.mock("./pool", async (importOriginal) => ({ ...(await importOriginal<typeof import("./pool")>()), loadAutoFillPool: m.loadPool, loadFirstFrames: m.loadFrames }));
vi.mock("./pick", () => ({ pickBestFiles: m.pick, PICK_MAX_CALLS: 24 }));
vi.mock("./aiCallsLeft", () => ({ aiCallsLeft: async () => 100 }));
vi.mock("./book", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./book")>()),
  bookAutoFillPosts: m.book,
}));
vi.mock("@/server/jobs/posting", () => ({ createPostJobForExistingMedia: vi.fn(), MediaItemUnavailableError: class extends Error {} }));
vi.mock("@/server/ai/captionWriter", () => ({ writeCaption: m.write, readRecentCaptions: m.recent }));
vi.mock("@/server/platforms/instagramPhoto", () => ({ storedPhotoSize: m.photoSize }));

import {
  bookForRun,
  captionForRun,
  collectAutoFillDue,
  finishRun,
  markRunFailed,
  pickForRun,
  prepareAutoFillRun,
} from "./run";

// Thursday 17 Dec 2026, 08:00 in Chicago (UTC-6). The week to fill is Mon 21 Dec.
const THU = new Date("2026-12-17T14:00:00.000Z");
const WED = new Date("2026-12-16T14:00:00.000Z");
const SAT = new Date("2026-12-19T14:00:00.000Z");
const SUN = new Date("2026-12-20T14:00:00.000Z");
const WEEK_KEY = "2026-12-21";
const WEEK_START = new Date("2026-12-21T06:00:00.000Z");
const WEEK_END = new Date("2026-12-28T06:00:00.000Z");
// Tuesday and Thursday 09:00 in Chicago that week.
const TUE_9 = "2026-12-22T15:00:00.000Z";
const THU_9 = "2026-12-24T15:00:00.000Z";

const LLM = {
  provider: "openai",
  apiKey: "test-key",
  baseUrl: "https://ai.example/v1",
  textModel: "text-model",
  visionModel: "vision-model",
  providerLabel: "OpenAI",
};

const WEEK_EVENT = { workspaceId: "ws1", kind: "week", weekKey: WEEK_KEY } as const;

function workspaceRow(over: Record<string, unknown> = {}) {
  return {
    id: "ws1",
    autoFillEnabledAt: new Date("2026-12-01T00:00:00Z"),
    autoFillUserId: "owner-1",
    autoFillTimeZone: "America/Chicago",
    autoFillPlatforms: ["instagram", "youtube"],
    autoFillIncludeChildren: false,
    postingSlots: [
      { day: 2, time: "09:00" },
      { day: 4, time: "09:00" },
    ],
    pausedAt: null,
    pausedReason: null,
    companyWebsite: null,
    brandVoice: null,
    brandVoiceExamples: null,
    youtubePrivacyDefault: "unlisted",
    ...over,
  };
}

function poolFile(id: string, over: Partial<PoolFile> = {}): PoolFile {
  return {
    id,
    mimeType: "image/jpeg",
    storageLocation: `https://blob.example/${id}.jpg`,
    sizeBytes: 1000,
    kind: "photo",
    durationSec: null,
    createdAt: new Date("2026-12-10T00:00:00Z"),
    sender: '["member","owner-1"]',
    ...over,
  };
}

const RUN_ROW = { id: "run1", workspaceId: "ws1", periodStart: WEEK_START, periodEnd: WEEK_END, createdAt: WED };

/** The week run that already exists for (ws1, WEEK_KEY), or null. */
let existingWeekRun: { id: string; status: string; updatedAt: Date } | null;

beforeEach(() => {
  vi.clearAllMocks();
  existingWeekRun = null;
  m.workspaceFindUnique.mockResolvedValue(workspaceRow());
  m.runFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
    where.id ? RUN_ROW : existingWeekRun,
  );
  m.runFindFirst.mockResolvedValue(null);
  m.runFindMany.mockResolvedValue([]);
  m.runUpsert.mockResolvedValue({ id: "run1" });
  m.runCreate.mockResolvedValue({ id: "run-now" });
  m.runUpdate.mockResolvedValue({});
  m.runUpdateMany.mockResolvedValue({ count: 1 });
  m.jobFindMany.mockResolvedValue([]);
  m.jobCount.mockResolvedValue(0);
  // By default one ticked platform has a working connection.
  m.connFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: false, metadata: null }]);
  m.isOwner.mockResolvedValue(true);
  m.quota.mockResolvedValue({ allowed: true });
  m.llm.mockReturnValue(LLM);
  m.loadPool.mockResolvedValue([poolFile("a"), poolFile("b")]);
  m.loadFrames.mockResolvedValue(new Map());
  m.recent.mockResolvedValue(["An older caption"]);
  m.book.mockResolvedValue({ booked: 0, skipped: 0 });
  m.photoSize.mockResolvedValue({ width: 1080, height: 1350 });
});

describe("collectAutoFillDue", () => {
  beforeEach(() => {
    m.workspaceFindMany.mockResolvedValue([{ id: "ws1", autoFillTimeZone: "America/Chicago" }]);
  });

  it("asks only for workspaces with auto-fill on", async () => {
    await collectAutoFillDue(THU);
    expect(m.workspaceFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { autoFillEnabledAt: { not: null } } }),
    );
  });

  it("is due on a Thursday in Chicago with no run yet: attempt 1", async () => {
    expect(await collectAutoFillDue(THU)).toEqual([{ workspaceId: "ws1", weekKey: WEEK_KEY, attempt: 1 }]);
  });

  it("is not due on a Wednesday", async () => {
    expect(await collectAutoFillDue(WED)).toEqual([]);
  });

  it("tries a failed week again with the next attempt", async () => {
    m.runFindMany.mockResolvedValue([
      { workspaceId: "ws1", weekKey: WEEK_KEY, status: "failed", attempts: 2, updatedAt: WED },
    ]);
    expect(await collectAutoFillDue(THU)).toEqual([{ workspaceId: "ws1", weekKey: WEEK_KEY, attempt: 3 }]);
  });

  it("stops after four attempts", async () => {
    m.runFindMany.mockResolvedValue([
      { workspaceId: "ws1", weekKey: WEEK_KEY, status: "failed", attempts: 4, updatedAt: WED },
    ]);
    expect(await collectAutoFillDue(THU)).toEqual([]);
  });

  it("is not due once the week is done", async () => {
    m.runFindMany.mockResolvedValue([
      { workspaceId: "ws1", weekKey: WEEK_KEY, status: "done", attempts: 1, updatedAt: WED },
    ]);
    expect(await collectAutoFillDue(THU)).toEqual([]);
  });

  it("starts a run again that was left started over 6 hours ago, but not one still going", async () => {
    const started = (updatedAt: Date) => [
      { workspaceId: "ws1", weekKey: WEEK_KEY, status: "started", attempts: 1, updatedAt },
    ];
    m.runFindMany.mockResolvedValueOnce(started(new Date(THU.getTime() - 7 * 3_600_000)));
    expect(await collectAutoFillDue(THU)).toEqual([{ workspaceId: "ws1", weekKey: WEEK_KEY, attempt: 2 }]);
    m.runFindMany.mockResolvedValueOnce(started(new Date(THU.getTime() - 60 * 60_000)));
    expect(await collectAutoFillDue(THU)).toEqual([]);
  });

  it("a done run of another week does not count for this one", async () => {
    m.runFindMany.mockResolvedValue([
      { workspaceId: "ws1", weekKey: "2026-12-14", status: "done", attempts: 1, updatedAt: WED },
    ]);
    expect(await collectAutoFillDue(THU)).toEqual([{ workspaceId: "ws1", weekKey: WEEK_KEY, attempt: 1 }]);
  });

  it("is not due when the stored time zone is not a real one", async () => {
    m.workspaceFindMany.mockResolvedValue([{ id: "ws1", autoFillTimeZone: "Mars/Olympus_Mons" }]);
    expect(await collectAutoFillDue(THU)).toEqual([]);
  });
});

describe("prepareAutoFillRun", () => {
  it("skips a workspace with auto-fill off, and writes no run", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillEnabledAt: null }));
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "off" });
    expect(m.runUpsert).not.toHaveBeenCalled();
  });

  it("skips when the owner who turned it on is no longer an owner", async () => {
    m.isOwner.mockResolvedValue(false);
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "owner_gone" });
    expect(m.isOwner).toHaveBeenCalledWith("owner-1", "ws1");
    expect(m.runUpsert).not.toHaveBeenCalled();
  });

  it("skips a paused workspace", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ pausedAt: new Date("2026-12-10T00:00:00Z") }));
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "paused" });
    expect(m.runUpsert).not.toHaveBeenCalled();
  });

  describe("with billing on", () => {
    const prior = process.env.BILLING_ENABLED;
    beforeEach(() => {
      process.env.BILLING_ENABLED = "true";
    });
    afterEach(() => {
      if (prior === undefined) delete process.env.BILLING_ENABLED;
      else process.env.BILLING_ENABLED = prior;
    });

    it("skips a workspace whose plan does not include auto-fill", async () => {
      m.workspaceFindUnique.mockResolvedValue(
        workspaceRow({ plan: "starter", planStatus: "active", currentPeriodEnd: new Date("2027-01-30T00:00:00Z") }),
      );
      expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "plan" });
      expect(m.runUpsert).not.toHaveBeenCalled();
    });
  });

  it("skips a week that is already done", async () => {
    existingWeekRun = { id: "run1", status: "done", updatedAt: WED };
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "done" });
    expect(m.runUpsert).not.toHaveBeenCalled();
  });

  it("with the posting times removed, finishes the run with nothing to fill", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ postingSlots: null }));
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "no_times" });
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 0, emptyTimes: 0, filesConsidered: 0, leftOutForChildren: 0 },
    });
    expect(m.loadPool).not.toHaveBeenCalled();
  });

  // R17 step 4: an earlier try booked every time and then failed; its posts
  // must not go out unannounced.
  it("with no free time but posts an earlier try booked, finishes the run and goes on to the email", async () => {
    m.jobFindMany.mockResolvedValue([{ scheduledFor: new Date(TUE_9) }, { scheduledFor: new Date(THU_9) }]);
    m.jobCount.mockResolvedValue(2);
    m.runFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { ...RUN_ROW, emailedAt: null } : existingWeekRun,
    );
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "finished", runId: "run1", noFreeTimes: true });
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 2, emptyTimes: 0, filesConsidered: 0, leftOutForChildren: 0 },
    });
    expect(m.loadPool).not.toHaveBeenCalled();
  });

  it("with no free time and posts already emailed about, stays silent", async () => {
    m.jobFindMany.mockResolvedValue([{ scheduledFor: new Date(TUE_9) }, { scheduledFor: new Date(THU_9) }]);
    m.jobCount.mockResolvedValue(2);
    m.runFindUnique.mockImplementation(async ({ where }: { where: { id?: string } }) =>
      where.id ? { ...RUN_ROW, emailedAt: new Date("2026-12-17T14:10:00Z") } : existingWeekRun,
    );
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "skip", reason: "no_times" });
  });

  it("creates the week's run for next Monday to the Monday after, in the owner's zone", async () => {
    const prepared = await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(prepared).toEqual({
      outcome: "ready",
      runId: "run1",
      times: [TUE_9, THU_9],
      candidates: [
        { id: "a", kind: "photo" },
        { id: "b", kind: "photo" },
      ],
    });
    expect(m.runUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { workspaceId_weekKey: { workspaceId: "ws1", weekKey: WEEK_KEY } },
        create: { workspaceId: "ws1", kind: "week", weekKey: WEEK_KEY, periodStart: WEEK_START, periodEnd: WEEK_END },
      }),
    );
    expect(m.loadPool).toHaveBeenCalledWith("ws1", THU, expect.any(Function));
  });

  it("leaves out a time a post already holds", async () => {
    m.jobFindMany.mockResolvedValue([{ scheduledFor: new Date(TUE_9) }]);
    const prepared = await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(prepared).toMatchObject({ outcome: "ready", times: [THU_9] });
    expect(m.jobFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ workspaceId: "ws1", status: { in: ["scheduled", "draft"] } }),
      }),
    );
  });

  it("with no new files, finishes the run so the email reads its counts, and only the email is left", async () => {
    m.loadPool.mockResolvedValue([]);
    const prepared = await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(prepared).toEqual({ outcome: "finished", runId: "run1", noFreeTimes: false });
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 0, emptyTimes: 2, filesConsidered: 0, leftOutForChildren: 0 },
    });
  });

  // R17 step 2: nothing could be booked, so the AI is not asked to rank or caption.
  it("with no ticked platform connected and working, finishes the run with the pool's size and only the email is left", async () => {
    m.connFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: true, metadata: null }]);
    const prepared = await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(prepared).toEqual({ outcome: "finished", runId: "run1", noFreeTimes: false });
    expect(m.connFindMany).toHaveBeenCalledWith({
      where: { workspaceId: "ws1", platform: { in: ["instagram", "youtube"] } },
      select: { platform: true, needsReconnect: true, metadata: true },
    });
    // Every file stays in: the email names the platforms, not the files.
    expect(m.loadPool).toHaveBeenCalledWith("ws1", THU, undefined);
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 0, emptyTimes: 2, filesConsidered: 2, leftOutForChildren: 0 },
    });
    expect(m.quota).not.toHaveBeenCalled();
    expect(m.pick).not.toHaveBeenCalled();
  });

  describe("with picture posts on", () => {
    const EMPTY_READY = { outcome: "ready", runId: "run1", times: [TUE_9, THU_9], candidates: [], picturePosts: true };
    beforeEach(() => m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillPicturePosts: true })));

    it("with no new files, goes on to the pictures and does not finish the run", async () => {
      m.loadPool.mockResolvedValue([]);
      expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual(EMPTY_READY);
      // A done run is never tried again, so the step after this one finishes it.
      expect(m.runUpdate).not.toHaveBeenCalled();
      expect(m.workspaceFindUnique.mock.calls[0][0].select).toMatchObject({ autoFillPicturePosts: true });
    });

    it("with files too, says so beside them", async () => {
      expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toMatchObject({ candidates: [{ id: "a" }, { id: "b" }], picturePosts: true });
    });

    it.each([
      ["only Google works", "google_business_profile", false],
      ["the only one that takes them needs reconnecting", "instagram", true],
    ])("%s: finishes the run as without them", async (_name, platform, needsReconnect) => {
      m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillPicturePosts: true, autoFillPlatforms: [platform] }));
      m.connFindMany.mockResolvedValue([{ platform, needsReconnect, metadata: { locationName: "accounts/1/locations/2" } }]);
      m.loadPool.mockResolvedValue([]);
      expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toEqual({ outcome: "finished", runId: "run1", noFreeTimes: false });
      m.loadPool.mockResolvedValue([poolFile("a")]);
      expect(await prepareAutoFillRun(WEEK_EVENT, THU)).not.toHaveProperty("picturePosts");
    });
  });

  it("counts a failed week's new attempt", async () => {
    existingWeekRun = { id: "run1", status: "failed", updatedAt: WED };
    await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(m.runUpsert.mock.calls[0][0].update).toEqual(
      expect.objectContaining({ status: "started", attempts: { increment: 1 } }),
    );
  });

  it("a retried prepare of the same attempt does not count it twice", async () => {
    existingWeekRun = { id: "run1", status: "started", updatedAt: new Date(THU.getTime() - 60_000) };
    await prepareAutoFillRun(WEEK_EVENT, THU);
    expect(m.runUpsert.mock.calls[0][0].update).not.toHaveProperty("attempts");
  });

  describe("Fill now", () => {
    const NOW_EVENT = { workspaceId: "ws1", kind: "now", requestedAt: THU.toISOString() } as const;

    it("creates its run for 12 hours from the request to 7 days from it", async () => {
      const prepared = await prepareAutoFillRun(NOW_EVENT, THU);
      expect(m.runCreate).toHaveBeenCalledWith({
        data: {
          workspaceId: "ws1",
          kind: "now",
          periodStart: new Date("2026-12-18T02:00:00.000Z"),
          periodEnd: new Date("2026-12-24T14:00:00.000Z"),
        },
        select: { id: true },
      });
      // Thursday 09:00 Chicago is 15:00 UTC, after the period ends.
      expect(prepared).toMatchObject({ outcome: "ready", runId: "run-now", times: [TUE_9] });
    });

    // R17 step 5: the owner pressed Fill now and was promised an email.
    it("with no free time, finishes the run and goes on to the email that says so", async () => {
      m.jobFindMany.mockResolvedValue([{ scheduledFor: new Date(TUE_9) }]);
      expect(await prepareAutoFillRun(NOW_EVENT, THU)).toEqual({
        outcome: "finished",
        runId: "run-now",
        noFreeTimes: true,
      });
      expect(m.runUpdate).toHaveBeenCalledWith({
        where: { id: "run-now" },
        data: { status: "done", postsBooked: 0, emptyTimes: 0, filesConsidered: 0, leftOutForChildren: 0 },
      });
    });

    it("a retried prepare finds its run and makes no second one", async () => {
      m.runFindFirst.mockResolvedValue({ id: "run-now", status: "started" });
      const prepared = await prepareAutoFillRun(NOW_EVENT, THU);
      expect(m.runFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { workspaceId: "ws1", kind: "now", createdAt: { gte: THU } },
          orderBy: { createdAt: "desc" },
        }),
      );
      expect(m.runCreate).not.toHaveBeenCalled();
      expect(prepared).toMatchObject({ outcome: "ready", runId: "run-now" });
    });
  });
});

describe("pickForRun", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(THU);
  });
  afterEach(() => vi.useRealTimers());

  it("with children left out, drops a file that may show a child and counts it", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a", "b"], mayShowChildIds: ["a"], shoots: new Map(), unreadableIds: [] });
    expect(await pickForRun("run1")).toEqual({
      chosen: [{ id: "b", mayShowChild: false }],
      leftOutForChildren: 1,
      considered: 2,
    });
  });

  it("with children included, keeps it", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillIncludeChildren: true }));
    m.pick.mockResolvedValue({ orderedIds: ["a", "b"], mayShowChildIds: ["a"], shoots: new Map(), unreadableIds: [] });
    expect(await pickForRun("run1")).toEqual({
      chosen: [
        { id: "a", mayShowChild: true },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 2,
    });
  });

  it("keeps no more picks than the run has times", async () => {
    m.loadPool.mockResolvedValue([poolFile("a"), poolFile("b"), poolFile("c")]);
    m.pick.mockResolvedValue({ orderedIds: ["c", "a", "b"], mayShowChildIds: [], shoots: new Map(), unreadableIds: [] });
    expect(await pickForRun("run1")).toEqual({
      chosen: [
        { id: "c", mayShowChild: false },
        { id: "a", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 3,
    });
  });

  // R13: what the email counts as "came in" is what the pick was shown.
  it("counts only the files offered to the pick: a pool of one video with no frames is none, and the AI is not asked", async () => {
    m.loadPool.mockResolvedValue([poolFile("w", { kind: "video", mimeType: "video/mp4" })]);
    m.loadFrames.mockResolvedValue(new Map());
    expect(await pickForRun("run1")).toEqual({ chosen: [], leftOutForChildren: 0, considered: 0 });
    expect(m.pick).not.toHaveBeenCalled();
  });

  it("with every time taken since prepare, asks the AI nothing but still counts the files offered", async () => {
    m.jobFindMany.mockResolvedValue([{ scheduledFor: new Date(TUE_9) }, { scheduledFor: new Date(THU_9) }]);
    expect(await pickForRun("run1")).toEqual({ chosen: [], leftOutForChildren: 0, considered: 2 });
    expect(m.pick).not.toHaveBeenCalled();
  });

  // R18: the pick is the only child screen, so it sees every stored still.
  it("shows a photo as itself and a video by all its stored frames; a video with no frames is not considered", async () => {
    m.loadPool.mockResolvedValue([
      poolFile("a"),
      poolFile("v", { kind: "video", mimeType: "video/mp4" }),
      poolFile("w", { kind: "video", mimeType: "video/mp4" }),
    ]);
    m.loadFrames.mockResolvedValue(new Map([["v", ["data:image/jpeg;base64,FIRST", "data:image/jpeg;base64,SECOND"]]]));
    m.pick.mockResolvedValue({ orderedIds: ["v", "a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: [] });
    expect(await pickForRun("run1")).toMatchObject({ considered: 2 });
    expect(m.loadFrames).toHaveBeenCalledWith(["v", "w"], "ws1");
    expect(m.pick).toHaveBeenCalledWith(LLM, [
      { id: "a", imageUrls: ["https://blob.example/a.jpg"] },
      { id: "v", imageUrls: ["data:image/jpeg;base64,FIRST", "data:image/jpeg;base64,SECOND"] },
    ], expect.any(Function), 24, 24);
  });

  it("leaves out a video whose third frame is the one that may show a child", async () => {
    const CHILD = "data:image/jpeg;base64,CHILD";
    m.loadPool.mockResolvedValue([poolFile("a"), poolFile("v", { kind: "video", mimeType: "video/mp4" })]);
    m.loadFrames.mockResolvedValue(
      new Map([["v", ["data:image/jpeg;base64,BEACH", "data:image/jpeg;base64,WAVE", CHILD]]]),
    );
    // A fake answer that flags whichever candidate was shown the child frame.
    m.pick.mockImplementation(async (_llm: unknown, candidates: { id: string; imageUrls: string[] }[]) => ({
      orderedIds: candidates.map((candidate) => candidate.id),
      mayShowChildIds: candidates.filter((candidate) => candidate.imageUrls.includes(CHILD)).map((candidate) => candidate.id),
      shoots: new Map(),
      unreadableIds: [],
    }));
    expect(await pickForRun("run1")).toEqual({
      chosen: [{ id: "a", mayShowChild: false }],
      leftOutForChildren: 1,
      considered: 2,
    });
  });

  // Red team follow-up 2026-12-24: marked with the run's own time, which the
  // email reads to say how many this run left out.
  it("leaves a file the AI can't read out of auto-fill, marked with the run's time", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: ["b"] });
    m.mediaUpdateMany.mockResolvedValue({ count: 1 });
    expect(await pickForRun("run1")).toMatchObject({ chosen: [{ id: "a", mayShowChild: false }], considered: 2 });
    expect(m.mediaUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["b"] }, workspaceId: "ws1", autoFillSkippedAt: null },
      data: { autoFillSkippedAt: WED },
    });
  });

  it("marks nothing when every file was read, and a mark that fails does not lose the pick", async () => {
    m.mediaUpdateMany.mockReset();
    m.pick.mockResolvedValue({ orderedIds: ["a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: [] });
    await pickForRun("run1");
    expect(m.mediaUpdateMany).not.toHaveBeenCalled();
    m.pick.mockResolvedValue({ orderedIds: ["a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: ["b"] });
    m.mediaUpdateMany.mockRejectedValue(new Error("connection refused"));
    expect(await pickForRun("run1")).toMatchObject({ chosen: [{ id: "a", mayShowChild: false }] });
  });

  it("counts each further AI call of the pick in the same budget, and says no once it is spent or unread", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: [] });
    await pickForRun("run1");
    const mayCallAgain = m.pick.mock.lastCall?.[2] as () => Promise<boolean>;
    m.quota.mockClear();
    await expect(mayCallAgain()).resolves.toBe(true);
    expect(m.quota).toHaveBeenCalledWith("ws1");
    m.quota.mockResolvedValueOnce({ allowed: false, budget: "workspace", retryAfterSeconds: 60 });
    await expect(mayCallAgain()).resolves.toBe(false);
    m.quota.mockResolvedValueOnce({ allowed: false, unavailable: true });
    await expect(mayCallAgain()).resolves.toBe(false);
  });

  it("fails without asking the AI when the workspace's AI budget is spent", async () => {
    m.quota.mockResolvedValue({ allowed: false, budget: "workspace", retryAfterSeconds: 60 });
    await expect(pickForRun("run1")).rejects.toBeInstanceOf(NonRetriableError);
    expect(m.pick).not.toHaveBeenCalled();
  });
});

describe("photo sets", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(THU);
    m.loadPool.mockResolvedValue(["a", "b", "c", "d", "e"].map((id) => poolFile(id)));
  });
  afterEach(() => vi.useRealTimers());
  const shoot = (...ids: string[]) => new Map(ids.map((id) => [id, "0-1"] as const));

  it("photos of one shoot share a post, and both free times are filled", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a", "b", "c", "d", "e"], mayShowChildIds: [], shoots: shoot("a", "b", "c", "d"), unreadableIds: [] });
    expect((await pickForRun("run1")).chosen).toEqual([
      { id: "a", morePhotoIds: ["b", "c", "d"], mayShowChild: false },
      { id: "e", mayShowChild: false },
    ]);
  });

  it("an upright and a wide photo of one shoot go in two posts on Instagram", async () => {
    m.photoSize.mockImplementation(async (src: string) =>
      src.endsWith("/b.jpg") ? { width: 1600, height: 1067 } : { width: 3024, height: 4032 },
    );
    m.pick.mockResolvedValue({ orderedIds: ["a", "b", "c"], mayShowChildIds: [], shoots: shoot("a", "b", "c"), unreadableIds: [] });
    expect((await pickForRun("run1")).chosen).toEqual([
      { id: "a", morePhotoIds: ["c"], mayShowChild: false },
      { id: "b", mayShowChild: false },
    ]);
  });

  it("reads the size only of photos that could share an Instagram post", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a", "b", "c", "d"], mayShowChildIds: [], shoots: new Map([["a", "0-1"], ["b", "0-1"], ["c", "0-2"]]), unreadableIds: [] });
    await pickForRun("run1");
    expect(m.photoSize.mock.calls.map(([src]) => src)).toEqual(["https://blob.example/a.jpg", "https://blob.example/b.jpg"]);
    m.photoSize.mockClear();
    m.connFindMany.mockResolvedValue([{ platform: "facebook_page", needsReconnect: false, metadata: null }]);
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillPlatforms: ["facebook_page"] }));
    await pickForRun("run1");
    expect(m.photoSize).not.toHaveBeenCalled();
  });

  it("with children left out, a photo that may show one never comes in with its set", async () => {
    m.pick.mockResolvedValue({ orderedIds: ["a", "b", "c"], mayShowChildIds: ["b"], shoots: shoot("a", "b", "c"), unreadableIds: [] });
    const picked = await pickForRun("run1");
    expect(picked.chosen.flatMap((post) => [post.id, ...(post.morePhotoIds ?? [])])).toEqual(["a", "c"]);
    expect(picked.leftOutForChildren).toBe(1);
  });

  it("with children included, the post says it may show one when any of its photos may", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillIncludeChildren: true }));
    m.pick.mockResolvedValue({ orderedIds: ["a", "b", "c", "e"], mayShowChildIds: ["c"], shoots: shoot("a", "b", "c"), unreadableIds: [] });
    expect((await pickForRun("run1")).chosen[0]).toEqual({ id: "a", morePhotoIds: ["b", "c"], mayShowChild: true });
  });

  it("the caption is written from all the set's photos still there, in the set's order", async () => {
    m.mediaFindFirst.mockResolvedValue({ mimeType: "image/jpeg", storageLocation: "https://b/a.jpg" });
    m.mediaFindMany.mockResolvedValue(["c", "b"].map((id) => ({ id, mimeType: "image/jpeg", storageLocation: `https://b/${id}.jpg` })));
    m.write.mockResolvedValue({ ok: true, caption: "All of it", model: "v", modelKind: "vision" });
    expect(await captionForRun("run1", "a", [], ["b", "gone", "c"])).toBe("All of it");
    expect(m.write.mock.lastCall?.[0].media).toEqual({ kind: "photos", imageUrls: ["https://b/a.jpg", "https://b/b.jpg", "https://b/c.jpg"] });
    expect(m.mediaFindMany.mock.lastCall?.[0].where).toEqual({ id: { in: ["b", "gone", "c"] }, workspaceId: "ws1", deletedAt: null });
    // The first one deleted: the others still get their caption.
    m.mediaFindFirst.mockResolvedValue(null);
    await captionForRun("run1", "a", [], ["b"]);
    expect(m.write.mock.lastCall?.[0].media).toEqual({ kind: "photo", imageUrl: "https://b/b.jpg" });
  });

  it("books a set as one item, beside a pick made before sets existed", async () => {
    m.mediaFindMany.mockResolvedValue(["a", "b", "c"].map((id) => ({ ...poolFile(id), userId: "owner-1", metadata: null, videoFrames: null })));
    const captions = [{ mediaItemId: "a", morePhotoIds: ["b"], caption: "Set" }, { mediaItemId: "c", caption: "Old" }];
    await bookForRun("run1", captions, [TUE_9, THU_9], { filesConsidered: 3, leftOutForChildren: 0 });
    expect(m.book.mock.lastCall?.[0].items.map((item: { files: PoolFile[] }) => item.files.map((file) => file.id))).toEqual([["a", "b"], ["c"]]);
  });
});

// Review 2026-12-25: photos took the posting times of a workspace that only
// fills YouTube, and the booking then left them all empty.
describe("the files no usable platform takes", () => {
  const video = poolFile("v", { kind: "video", mimeType: "video/mp4" });
  const conn = (platform: string, metadata: unknown = null) => ({ platform, needsReconnect: false, metadata });
  const takes = () => m.loadPool.mock.calls[0][2] as (file: PoolFile) => boolean;

  it.each([
    ["prepare", () => prepareAutoFillRun(WEEK_EVENT, THU)],
    ["pick", () => pickForRun("run1")],
  ])("%s asks the pool only for files a usable ticked platform takes", async (_step, run) => {
    m.pick.mockResolvedValue({ orderedIds: ["a"], mayShowChildIds: [], shoots: new Map(), unreadableIds: [] });
    m.connFindMany.mockResolvedValue([conn("youtube")]);
    await run();
    expect(takes()(poolFile("a"))).toBe(false);
    expect(takes()(video)).toBe(true);
  });

  it("the last working platform lost between prepare and pick: the files still count as in, and the AI is not asked", async () => {
    m.connFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: true, metadata: null }]);
    expect(await pickForRun("run1")).toEqual({ chosen: [], leftOutForChildren: 0, considered: 2 });
    expect(m.pick).not.toHaveBeenCalled();
  });

  it("Google with no business location chosen is not usable; with one it is", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillPlatforms: ["google_business_profile"] }));
    m.connFindMany.mockResolvedValue([conn("google_business_profile", { locationName: null })]);
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toMatchObject({ outcome: "finished" });
    m.connFindMany.mockResolvedValue([conn("google_business_profile", { locationName: "accounts/1/locations/2" })]);
    expect(await prepareAutoFillRun(WEEK_EVENT, THU)).toMatchObject({ outcome: "ready" });
  });
});

describe("captionForRun", () => {
  beforeEach(() => {
    m.mediaFindFirst.mockResolvedValue({ mimeType: "image/jpeg", storageLocation: "https://blob.example/a.jpg" });
  });

  it("tries again after one failure and returns the caption", async () => {
    m.write
      .mockRejectedValueOnce(new DOMException("The operation timed out.", "TimeoutError"))
      .mockResolvedValueOnce({ ok: true, caption: "Sunny waves today", model: "vision-model", modelKind: "vision" });
    expect(await captionForRun("run1", "a", ["Earlier caption"])).toBe("Sunny waves today");
    expect(m.write).toHaveBeenCalledTimes(2);
    expect(m.write).toHaveBeenLastCalledWith(
      expect.objectContaining({
        llm: LLM,
        media: { kind: "photo", imageUrl: "https://blob.example/a.jpg" },
        recentCaptions: ["An older caption"],
        avoidCaptions: ["Earlier caption"],
        hasOwnCaptions: true,
        timeoutMs: 60_000,
      }),
    );
    expect(m.mediaFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "a", workspaceId: "ws1", deletedAt: null } }),
    );
  });

  it("gives up after two failures", async () => {
    m.write.mockResolvedValue({ ok: false, reason: "failed", status: 500, model: "vision-model", modelKind: "vision" });
    expect(await captionForRun("run1", "a", [])).toBeNull();
    expect(m.write).toHaveBeenCalledTimes(2);
  });

  it("returns nothing without asking the AI when the AI budget is spent", async () => {
    m.quota.mockResolvedValue({ allowed: false, budget: "workspace" });
    expect(await captionForRun("run1", "a", [])).toBeNull();
    expect(m.write).not.toHaveBeenCalled();
  });

  it("shows a video through all its stored frames", async () => {
    m.mediaFindFirst.mockResolvedValue({ mimeType: "video/mp4", storageLocation: "https://blob.example/v.mp4" });
    m.loadFrames.mockResolvedValue(new Map([["v", ["data:image/jpeg;base64,1", "data:image/jpeg;base64,2"]]]));
    m.write.mockResolvedValue({ ok: true, caption: "Look at this", model: "vision-model", modelKind: "vision" });
    await captionForRun("run1", "v", []);
    expect(m.loadFrames).toHaveBeenCalledWith(["v"], "ws1");
    expect(m.write).toHaveBeenCalledWith(
      expect.objectContaining({ media: { kind: "video", frames: ["data:image/jpeg;base64,1", "data:image/jpeg;base64,2"] } }),
    );
  });
});

describe("bookForRun", () => {
  const T1 = "2026-12-21T15:00:00.000Z";
  const T2 = "2026-12-22T15:00:00.000Z";
  const T3 = "2026-12-23T15:00:00.000Z";
  const mediaRow = (id: string) => ({
    id,
    mimeType: "image/jpeg",
    storageLocation: `https://blob.example/${id}.jpg`,
    userId: "owner-1", metadata: null, sizeBytes: 1000,
    createdAt: new Date("2026-12-10T00:00:00Z"),
    videoFrames: null,
  });
  const connections = [
    { platform: "instagram", needsReconnect: false },
    { platform: "youtube", needsReconnect: true },
  ];

  beforeEach(() => {
    m.mediaFindMany.mockResolvedValue([mediaRow("a"), mediaRow("b"), mediaRow("c")]);
    // Answers like the database would for the where it is given.
    m.connFindMany.mockImplementation(
      async ({ where }: { where: { workspaceId: string; platform: { in: string[] } } }) =>
        connections.filter((c) => where.platform.in.includes(c.platform)).map((c) => ({ ...c, metadata: null })),
    );
  });

  const CAPTIONS = [
    { mediaItemId: "a", caption: "First" },
    { mediaItemId: "b", caption: null },
    { mediaItemId: "c", caption: "Third" },
  ];
  const COUNTS = { filesConsidered: 5, leftOutForChildren: 1 };

  it("books the captioned files at the first times in order; a file without a caption is left out", async () => {
    m.book.mockResolvedValue({ booked: 2, skipped: 0 });
    m.jobCount.mockResolvedValue(2);
    expect(await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS)).toEqual({ booked: 2, skipped: 0 });
    const args = m.book.mock.calls[0][0];
    expect(args).toMatchObject({ runId: "run1", workspaceId: "ws1", userId: "owner-1", ticked: ["instagram", "youtube"], youtubePrivacy: "unlisted" });
    expect(args.items.map((item: { files: PoolFile[]; caption: string; at: Date }) => [item.files[0].id, item.caption, item.at.toISOString()])).toEqual([
      ["a", "First", T1],
      ["c", "Third", T2],
    ]);
    expect(args.items[0].files[0]).toEqual(poolFile("a"));
    expect(m.mediaFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ["a", "c"] }, workspaceId: "ws1" } }));
  });

  // M3 (R17 step 6): turned off while the run was going.
  it("with auto-fill turned off since the run started, books nothing, finishes the run and says so", async () => {
    m.workspaceFindUnique.mockResolvedValue(workspaceRow({ autoFillEnabledAt: null }));
    expect(await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS)).toEqual({ booked: 0, skipped: 0, turnedOff: true });
    expect(m.book).not.toHaveBeenCalled();
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 0, emptyTimes: 3, filesConsidered: 5, leftOutForChildren: 1 },
    });
  });

  // Review 27 Dec 2026: the free times were read before the picking and the
  // captions, so a post scheduled by hand meanwhile got a second one beside it.
  it("a time someone took by hand meanwhile is passed over: the posts move to the next free ones", async () => {
    m.jobFindMany.mockImplementation(async ({ where }: { where: { autoFillRunId?: string } }) =>
      where.autoFillRunId ? [] : [{ scheduledFor: new Date(Date.parse(T1) + 3 * 60_000) }],
    );
    m.jobCount.mockResolvedValue(2);
    await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS);
    expect(m.book.mock.calls[0][0].items.map((item: { files: PoolFile[]; at: Date }) => [item.files[0].id, item.at.toISOString()])).toEqual([
      ["a", T2],
      ["c", T3],
    ]);
    // The time taken by hand is not one left empty.
    expect(m.runUpdate.mock.lastCall?.[0].data).toMatchObject({ postsBooked: 2, emptyTimes: 0 });
  });

  it("a retried step leaves the post it booked at its time, and books the rest at the times after it", async () => {
    m.jobFindMany.mockImplementation(async ({ where }: { where: { autoFillRunId?: string } }) =>
      where.autoFillRunId
        ? [{ status: "scheduled", mediaItemId: "a", media: [] }]
        : [{ scheduledFor: new Date(T1) }],
    );
    m.jobCount.mockResolvedValue(2);
    await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS);
    expect(m.book.mock.calls[0][0].items.map((item: { files: PoolFile[]; at: Date }) => [item.files[0].id, item.at.toISOString()])).toEqual([["c", T2]]);
    expect(m.runUpdate.mock.lastCall?.[0].data).toMatchObject({ postsBooked: 2, emptyTimes: 1 });
  });

  it("does not count a connection that needs reconnecting as usable", async () => {
    await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS);
    expect([...m.book.mock.calls[0][0].usable]).toEqual(["instagram"]);
  });

  it("finishes the run with the posts it holds, not what this attempt booked (R8)", async () => {
    // A retried step: the earlier attempt booked one, this one books the other.
    m.book.mockResolvedValue({ booked: 1, skipped: 0 });
    m.jobCount.mockResolvedValue(2);
    expect(await bookForRun("run1", CAPTIONS, [T1, T2, T3], COUNTS)).toEqual({ booked: 2, skipped: 0 });
    expect(m.jobCount).toHaveBeenCalledWith({
      where: { workspaceId: "ws1", autoFillRunId: "run1", status: { not: "cancelled" } },
    });
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 2, emptyTimes: 1, filesConsidered: 5, leftOutForChildren: 1 },
    });
  });
});

describe("finishRun", () => {
  it("never writes a negative number of empty times", async () => {
    m.jobCount.mockResolvedValue(3);
    await finishRun("run1", { filesConsidered: 3, leftOutForChildren: 0, times: 2 });
    expect(m.runUpdate).toHaveBeenCalledWith({
      where: { id: "run1" },
      data: { status: "done", postsBooked: 3, emptyTimes: 0, filesConsidered: 3, leftOutForChildren: 0 },
    });
  });
});

describe("markRunFailed", () => {
  beforeEach(() => {
    existingWeekRun = { id: "run1", status: "started", updatedAt: SUN };
  });

  it("marks a week's run failed and asks for the could-not-fill email on the owner's Sunday", async () => {
    expect(await markRunFailed(WEEK_EVENT, SUN)).toEqual({ sendCouldNotFill: true, runId: "run1" });
    expect(m.runUpdateMany).toHaveBeenCalledWith({
      where: { id: "run1", workspaceId: "ws1", status: { not: "done" } },
      data: { status: "failed" },
    });
  });

  it("before Sunday, marks it failed and sends nothing: tomorrow tries again", async () => {
    expect(await markRunFailed(WEEK_EVENT, SAT)).toEqual({ sendCouldNotFill: false, runId: "run1" });
    expect(m.runUpdateMany).toHaveBeenCalled();
  });

  it("leaves a done run done (only its email failed), and sends nothing", async () => {
    m.runUpdateMany.mockResolvedValue({ count: 0 });
    expect(await markRunFailed(WEEK_EVENT, SUN)).toEqual({ sendCouldNotFill: false, runId: "run1" });
  });

  // Red team follow-up 2026-12-24: the owner was told "You'll get an email".
  it("marks a Fill now run failed and asks for the email on any day", async () => {
    m.runFindFirst.mockResolvedValue({ id: "run-now", status: "started" });
    expect(await markRunFailed({ workspaceId: "ws1", kind: "now", requestedAt: SAT.toISOString() }, SAT)).toEqual({
      sendCouldNotFill: true,
      runId: "run-now",
    });
    expect(m.runUpdateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "run-now" }) }));
  });

  it("a Fill now that is done (only its email failed) sends no could-not-fill email", async () => {
    m.runFindFirst.mockResolvedValue({ id: "run-now", status: "done" });
    m.runUpdateMany.mockResolvedValue({ count: 0 });
    expect(await markRunFailed({ workspaceId: "ws1", kind: "now", requestedAt: SAT.toISOString() }, SAT)).toEqual({
      sendCouldNotFill: false,
      runId: "run-now",
    });
  });

  it("with no run row, marks nothing", async () => {
    existingWeekRun = null;
    expect(await markRunFailed(WEEK_EVENT, SUN)).toEqual({ sendCouldNotFill: false, runId: null });
    expect(m.runUpdateMany).not.toHaveBeenCalled();
  });
});
