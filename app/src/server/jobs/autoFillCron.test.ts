import { NonRetriableError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The two functions' wiring. The run's logic has its own suite
// (server/autoFill/run.test.ts); here prepare, pick and the captions are
// canned, while the booking and the email (and, for the frameless video, the
// pick) run for real on a fake database, so those paths are shown end to end.
// No database, AI provider, Resend or Inngest is reached.
const db = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  workspaceFindUnique: vi.fn(),
  connFindMany: vi.fn(),
  mediaFindMany: vi.fn(),
  mediaFindFirst: vi.fn(),
  framesFindMany: vi.fn(),
  jobFindFirst: vi.fn(),
  jobFindMany: vi.fn(),
  jobCount: vi.fn(),
  memberFindMany: vi.fn(),
  linkFindFirst: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    autoFillRun: {
      findUnique: vi.fn(async () => db.run),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(db.run, data)),
    },
    workspace: { findUnique: db.workspaceFindUnique },
    workspaceMember: { findMany: db.memberFindMany },
    workspaceUploadLink: { findFirst: db.linkFindFirst },
    socialConnection: { findMany: db.connFindMany },
    mediaItem: { findMany: db.mediaFindMany, findFirst: db.mediaFindFirst, count: async () => 0 },
    mediaVideoFrames: { findMany: db.framesFindMany },
    postJob: { findFirst: db.jobFindFirst, findMany: db.jobFindMany, count: db.jobCount },
  },
}));
vi.mock("@vercel/blob", () => ({ del: vi.fn() }));
vi.mock("@/lib/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/llm")>()),
  resolveLlmConfig: vi.fn(() => ({
    provider: "openai",
    apiKey: "test-key",
    baseUrl: "https://ai.example/v1",
    textModel: "text-model",
    visionModel: "vision-model",
    providerLabel: "OpenAI",
  })),
}));
vi.mock("@/lib/aiGuards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/aiGuards")>()),
  checkWorkspaceAiQuota: vi.fn(async () => ({ allowed: true })),
}));
vi.mock("@/server/autoFill/pick", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/autoFill/pick")>()),
  pickBestFiles: vi.fn(),
}));
vi.mock("@/server/notifications/email", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/email")>()),
  sendEmailOutcome: vi.fn(async () => ({ sent: true })),
}));
vi.mock("@/server/autoFill/run", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/autoFill/run")>();
  return {
    ...actual,
    collectAutoFillDue: vi.fn(),
    prepareAutoFillRun: vi.fn(),
    pickForRun: vi.fn(),
    captionForRun: vi.fn(),
    bookForRun: vi.fn(actual.bookForRun),
    markRunFailed: vi.fn(),
  };
});
vi.mock("@/server/notifications/autoFillEmail", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/notifications/autoFillEmail")>();
  return { ...actual, sendAutoFillEmails: vi.fn(actual.sendAutoFillEmails) };
});
vi.mock("@/server/autoFill/picturePosts", () => ({ makePicturePosts: vi.fn() }));
vi.mock("@/server/jobs/posting", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/jobs/posting")>();
  return { ...actual, createPostJobForExistingMedia: vi.fn() };
});

import {
  AUTO_FILL_RUN_EVENT,
  bookForRun,
  captionForRun,
  collectAutoFillDue,
  markRunFailed,
  pickForRun,
  prepareAutoFillRun,
  type PreparedAutoFillRun,
} from "@/server/autoFill/run";
import { pickBestFiles } from "@/server/autoFill/pick";
import { makePicturePosts } from "@/server/autoFill/picturePosts";
import { sendAutoFillEmails } from "@/server/notifications/autoFillEmail";
import { sendEmailOutcome } from "@/server/notifications/email";
import { createPostJobForExistingMedia } from "@/server/jobs/posting";

import { autoFillDaily, autoFillRun, failAutoFillRun, inngestFunctions } from "./inngest-functions";

type Configurable = {
  getConfig(opts: { baseUrl: URL; appPrefix: string }): Array<{ id: string; triggers: unknown }>;
};

function registeredTriggers(fn: unknown, id: string): unknown {
  return (fn as Configurable).getConfig
    .call(fn, { baseUrl: new URL("https://app.example/api/inngest"), appPrefix: "vibe-socials" })
    .find((config) => config.id === `vibe-socials-${id}`)?.triggers;
}

const optsOf = (fn: unknown) => (fn as { opts: Record<string, unknown> }).opts;
const handlerOf = (fn: unknown) => (fn as { fn: (args: unknown) => Promise<unknown> }).fn;

function fakeStep() {
  const order: string[] = [];
  const outputs: Record<string, unknown> = {};
  return {
    order,
    outputs,
    run: vi.fn(async (id: string, cb: () => unknown) => {
      order.push(id);
      const out = await cb();
      const json = out === undefined ? undefined : JSON.parse(JSON.stringify(out));
      outputs[id] = json;
      return json;
    }),
    sendEvent: vi.fn(async (id: string) => {
      order.push(`sendEvent:${id}`);
      return { ids: [] };
    }),
  };
}

const WEEK_DATA = { workspaceId: "ws1", kind: "week", weekKey: "2026-12-21" } as const;
const TIMES = ["2026-12-22T15:00:00.000Z", "2026-12-24T15:00:00.000Z"];
const READY: Extract<PreparedAutoFillRun, { outcome: "ready" }> = {
  outcome: "ready",
  runId: "run1",
  times: TIMES,
  candidates: [
    { id: "a", kind: "photo" },
    { id: "b", kind: "photo" },
  ],
};

/** A week run's row as finishRun leaves it, for the tests whose email runs for real. */
function finishedRun(over: Record<string, unknown> = {}) {
  return {
    id: "run1",
    workspaceId: "ws1",
    kind: "week",
    weekKey: "2026-12-21",
    periodStart: new Date("2026-12-21T06:00:00Z"),
    periodEnd: new Date("2026-12-28T06:00:00Z"),
    status: "done",
    filesConsidered: 0,
    postsBooked: 0,
    emptyTimes: 0,
    leftOutForChildren: 0,
    emailedAt: null,
    ...over,
  };
}

/** The ticked platforms' connections, answered as the database would for the where it is given. */
function connectionsAre(connections: { platform: string; needsReconnect: boolean }[]) {
  db.connFindMany.mockImplementation(async ({ where }: { where: { needsReconnect?: boolean; platform?: { in: string[] } } }) =>
    connections
      .filter((c) => where.needsReconnect === undefined || c.needsReconnect === where.needsReconnect)
      .filter((c) => !where.platform || where.platform.in.includes(c.platform))
      .map((c) => ({ platform: c.platform, needsReconnect: c.needsReconnect })),
  );
}

/** The real email step, sending through the mocked Resend call. */
async function sendForReal() {
  vi.mocked(sendAutoFillEmails).mockImplementation(
    (await vi.importActual<typeof import("@/server/notifications/autoFillEmail")>("@/server/notifications/autoFillEmail"))
      .sendAutoFillEmails,
  );
  db.memberFindMany.mockResolvedValue([{ userId: "owner-1", user: { email: "owner@example.test", timeZone: null } }]);
  db.linkFindFirst.mockResolvedValue(null);
}

async function runWeek(step = fakeStep()) {
  const result = await handlerOf(autoFillRun)({ event: { name: AUTO_FILL_RUN_EVENT, data: WEEK_DATA }, step, runId: "r1" });
  return { step, result };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  db.run = {};
  vi.mocked(sendAutoFillEmails).mockResolvedValue({ sent: 1, failed: 0 });
  vi.mocked(bookForRun).mockResolvedValue({ booked: 2, skipped: 0 });
});

describe("autoFillDaily (auto-fill-daily)", () => {
  it("is registered, skips a tick while one is going, and runs daily at 14:00 UTC", () => {
    expect(inngestFunctions).toContain(autoFillDaily);
    expect(optsOf(autoFillDaily)).toMatchObject({
      id: "auto-fill-daily",
      name: "Weekly Auto-fill Daily Check",
      singleton: { mode: "skip" },
    });
    expect(registeredTriggers(autoFillDaily, "auto-fill-daily")).toEqual([{ cron: "0 14 * * *" }]);
  });

  it("starts one run per due workspace, its event id naming the week, the attempt and the UTC day (R12)", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-17T14:00:03.000Z"));
    try {
      vi.mocked(collectAutoFillDue).mockResolvedValue([
        { workspaceId: "ws1", weekKey: "2026-12-21", attempt: 1 },
        { workspaceId: "ws2", weekKey: "2026-12-21", attempt: 3 },
      ]);
      const step = fakeStep();

      await handlerOf(autoFillDaily)({ event: {}, step, runId: "d1" });

      expect(collectAutoFillDue).toHaveBeenCalledWith(new Date("2026-12-17T14:00:03.000Z"));
      expect(step.order).toEqual(["collect", "sendEvent:start-runs"]);
      expect(step.sendEvent).toHaveBeenCalledWith("start-runs", [
        {
          id: "auto-fill/ws1/2026-12-21/1/2026-12-17",
          name: "autofill/run.requested",
          data: { workspaceId: "ws1", kind: "week", weekKey: "2026-12-21" },
        },
        {
          id: "auto-fill/ws2/2026-12-21/3/2026-12-17",
          name: "autofill/run.requested",
          data: { workspaceId: "ws2", kind: "week", weekKey: "2026-12-21" },
        },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  // R12: a skip writes no run row, so the next day's attempt number is the
  // same; without the day, Inngest would drop it as a repeat within 24 hours.
  it("a workspace due again the next day gets a new event id", async () => {
    vi.mocked(collectAutoFillDue).mockResolvedValue([{ workspaceId: "ws1", weekKey: "2026-12-21", attempt: 1 }]);
    const ids: string[] = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (const at of ["2026-12-17T14:00:05.000Z", "2026-12-18T14:00:01.000Z"]) {
        vi.setSystemTime(new Date(at));
        const step = fakeStep();
        await handlerOf(autoFillDaily)({ event: {}, step, runId: "d1" });
        ids.push(...(step.sendEvent.mock.calls[0] as unknown as [string, { id: string }[]])[1].map((event) => event.id));
      }
    } finally {
      vi.useRealTimers();
    }
    expect(ids).toEqual(["auto-fill/ws1/2026-12-21/1/2026-12-17", "auto-fill/ws1/2026-12-21/1/2026-12-18"]);
  });

  // A replay of the send (after a failed sendEvent) reads collect's saved
  // output; a day read from the clock then could cross midnight and send twice.
  it("takes the day from the saved check, so a replay after midnight keeps the same id", async () => {
    const step = fakeStep();
    const saved = { day: "2026-12-17", due: [{ workspaceId: "ws1", weekKey: "2026-12-21", attempt: 2 }] };
    step.run.mockImplementation(async (id: string) => {
      step.order.push(id);
      return saved;
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-18T00:00:02.000Z"));
    try {
      await handlerOf(autoFillDaily)({ event: {}, step, runId: "d1" });
    } finally {
      vi.useRealTimers();
    }
    expect(collectAutoFillDue).not.toHaveBeenCalled();
    expect(step.sendEvent).toHaveBeenCalledWith("start-runs", [
      expect.objectContaining({ id: "auto-fill/ws1/2026-12-21/2/2026-12-17" }),
    ]);
  });

  it("sends nothing on a day with nothing due: one step", async () => {
    vi.mocked(collectAutoFillDue).mockResolvedValue([]);
    const step = fakeStep();

    await handlerOf(autoFillDaily)({ event: {}, step, runId: "d1" });

    expect(step.order).toEqual(["collect"]);
    expect(step.sendEvent).not.toHaveBeenCalled();
  });
});

describe("autoFillRun (auto-fill-run)", () => {
  it("is registered on its event, one run per workspace at a time, retried twice, with its failure handler", () => {
    expect(inngestFunctions).toContain(autoFillRun);
    expect(AUTO_FILL_RUN_EVENT).toBe("autofill/run.requested");
    expect(optsOf(autoFillRun)).toMatchObject({
      id: "auto-fill-run",
      name: "Weekly Auto-fill Run",
      concurrency: { key: "event.data.workspaceId", limit: 1 },
      retries: 2,
      onFailure: failAutoFillRun,
    });
    expect(registeredTriggers(autoFillRun, "auto-fill-run")).toEqual([{ event: "autofill/run.requested" }]);
  });

  it("prepares, picks, writes one caption per file in order, books and emails", async () => {
    // Three files in the pool, one a video without frames that the pick was never shown.
    vi.mocked(prepareAutoFillRun).mockResolvedValue({
      ...READY,
      candidates: [...READY.candidates, { id: "w", kind: "video" }],
    });
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 1,
      considered: 2,
    });
    vi.mocked(captionForRun).mockImplementation(async (_runId, id) => `Caption for ${id}`);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-b", "book", "email"]);
    expect(prepareAutoFillRun).toHaveBeenCalledWith(WEEK_DATA, expect.any(Date));
    expect(pickForRun).toHaveBeenCalledWith("run1");
    // Each caption is written avoiding the ones before it.
    expect(captionForRun).toHaveBeenNthCalledWith(1, "run1", "a", [], undefined);
    expect(captionForRun).toHaveBeenNthCalledWith(2, "run1", "b", ["Caption for a"], undefined);
    expect(bookForRun).toHaveBeenCalledWith(
      "run1",
      [
        { mediaItemId: "a", caption: "Caption for a" },
        { mediaItemId: "b", caption: "Caption for b" },
      ],
      TIMES,
      // R13: the files the pick was shown, not the pool's size.
      { filesConsidered: 2, leftOutForChildren: 1 },
    );
    expect(sendAutoFillEmails).toHaveBeenCalledWith("run1");
  });

  it("a post with several photos has one caption step, and its photos go on to the caption and the booking", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", morePhotoIds: ["b", "c"], mayShowChild: false },
        { id: "d", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 4,
    });
    vi.mocked(captionForRun).mockImplementation(async (_runId, id) => `Caption for ${id}`);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-d", "book", "email"]);
    expect(captionForRun).toHaveBeenNthCalledWith(1, "run1", "a", [], ["b", "c"]);
    expect(vi.mocked(bookForRun).mock.lastCall?.[1]).toEqual([
      { mediaItemId: "a", morePhotoIds: ["b", "c"], caption: "Caption for a" },
      { mediaItemId: "d", caption: "Caption for d" },
    ]);
  });

  it("a caption that could not be written is passed on as nothing and not avoided", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 2,
    });
    vi.mocked(captionForRun).mockResolvedValueOnce(null).mockResolvedValueOnce("Caption for b");

    await runWeek();

    expect(captionForRun).toHaveBeenNthCalledWith(2, "run1", "b", [], undefined);
    expect(vi.mocked(bookForRun).mock.calls[0][1]).toEqual([
      { mediaItemId: "a", caption: null },
      { mediaItemId: "b", caption: "Caption for b" },
    ]);
  });

  it("when nothing came in, goes straight from prepare to the email", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ outcome: "finished", runId: "run1", noFreeTimes: false });

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "email"]);
    expect(pickForRun).not.toHaveBeenCalled();
    expect(sendAutoFillEmails).toHaveBeenCalledWith("run1");
  });

  it("with no posting times left, stops after prepare and sends no email", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ outcome: "skip", reason: "no_times" });

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare"]);
    expect(sendAutoFillEmails).not.toHaveBeenCalled();
  });

  // R17 step 2: prepare finishes the run without asking the AI anything.
  it("with no ticked platform connected and working, goes from prepare to the email, which says why", async () => {
    await sendForReal();
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ outcome: "finished", runId: "run1", noFreeTimes: false });
    db.run = finishedRun({ filesConsidered: 2, emptyTimes: 2 });
    db.workspaceFindUnique.mockResolvedValue({
      name: "Surf Co",
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram", "facebook_page"],
    });
    connectionsAre([{ platform: "instagram", needsReconnect: true }]);
    db.mediaFindMany.mockResolvedValue([]);
    db.jobFindMany.mockResolvedValue([]);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "email"]);
    expect(pickForRun).not.toHaveBeenCalled();
    expect(captionForRun).not.toHaveBeenCalled();
    const sent = vi.mocked(sendEmailOutcome).mock.calls[0][0];
    expect(sent.subject).toBe("Nothing was booked for next week for Surf Co");
    expect(sent.text).toContain("2 new files came in, but nothing was booked.");
    expect(sent.text).toContain(
      "None of the platforms ticked in Settings, Weekly auto-fill is connected. Connect one in Settings, Connections.",
    );
    expect(sent.text).toContain("Instagram needs reconnecting, so it was left out.");
  });

  // R17 step 4: an earlier try booked every time, then failed.
  it("with no free time but posts an earlier try booked, goes from prepare to the booked email", async () => {
    await sendForReal();
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ outcome: "finished", runId: "run1", noFreeTimes: true });
    db.run = finishedRun({ postsBooked: 2 });
    db.workspaceFindUnique.mockResolvedValue({
      name: "Surf Co",
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram"],
    });
    connectionsAre([{ platform: "instagram", needsReconnect: false }]);
    db.jobFindMany.mockResolvedValue(
      TIMES.map((time, index) => ({ scheduledFor: new Date(time), baseCaption: `Caption ${index + 1}`, _count: { media: 0 } })),
    );

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "email"]);
    expect(sendAutoFillEmails).toHaveBeenCalledWith("run1", { noFreeTimes: true });
    expect(vi.mocked(sendEmailOutcome).mock.calls[0][0].subject).toBe("Next week is booked: 2 posts for Surf Co");
  });

  // R17 step 5: the owner pressed Fill now and was promised an email.
  it("a Fill now with no free time goes from prepare to the email that says so", async () => {
    await sendForReal();
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ outcome: "finished", runId: "run1", noFreeTimes: true });
    db.run = finishedRun({ kind: "now", weekKey: null });
    db.workspaceFindUnique.mockResolvedValue({
      name: "Surf Co",
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram"],
    });
    connectionsAre([{ platform: "instagram", needsReconnect: false }]);
    db.jobFindMany.mockResolvedValue([]);

    const step = fakeStep();
    await handlerOf(autoFillRun)({
      event: { name: AUTO_FILL_RUN_EVENT, data: { workspaceId: "ws1", kind: "now", requestedAt: "2026-12-17T14:00:00.000Z" } },
      step,
      runId: "r1",
    });

    expect(step.order).toEqual(["prepare", "email"]);
    expect(sendAutoFillEmails).toHaveBeenCalledWith("run1", { noFreeTimes: true });
    const sent = vi.mocked(sendEmailOutcome).mock.calls[0][0];
    expect(sent.subject).toBe("Nothing was booked for the next 7 days for Surf Co");
    expect(sent.text).toContain(
      "There are no free posting times in the next 7 days. Add posting times in Settings, Posting times.",
    );
  });

  // R17 step 3: an AI outage or a spent budget wrote no caption at all.
  it("when every chosen file's caption failed, fails the run before booking: no book, no email", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 2,
    });
    vi.mocked(captionForRun).mockResolvedValue(null);
    const step = fakeStep();

    await expect(runWeek(step)).rejects.toBeInstanceOf(NonRetriableError);

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-b"]);
    expect(bookForRun).not.toHaveBeenCalled();
    expect(sendAutoFillEmails).not.toHaveBeenCalled();
  });

  it("when the pick chose nothing, there is no caption to fail: it books and emails", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({ chosen: [], leftOutForChildren: 2, considered: 2 });

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "book", "email"]);
  });

  // M3 (R17 step 6): turned off while the run was going.
  it("when auto-fill was turned off during the run, ends after the booking with no email", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({ chosen: [{ id: "a", mayShowChild: false }], leftOutForChildren: 0, considered: 2 });
    vi.mocked(captionForRun).mockResolvedValue("Caption for a");
    vi.mocked(bookForRun).mockResolvedValue({ booked: 0, skipped: 0, turnedOff: true });

    const { step, result } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "book"]);
    expect(sendAutoFillEmails).not.toHaveBeenCalled();
    expect(result).toEqual({ autoFillRunId: "run1", booked: 0, skipped: "off" });
  });

  it("with every ticked platform needing reconnecting since prepare, books nothing and the email says why", async () => {
    vi.mocked(bookForRun).mockImplementation((await vi.importActual<typeof import("@/server/autoFill/run")>("@/server/autoFill/run")).bookForRun);
    await sendForReal();
    db.run = finishedRun({ status: "started" });
    db.workspaceFindUnique.mockResolvedValue({
      name: "Surf Co",
      autoFillEnabledAt: new Date("2026-12-01T00:00:00Z"),
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram", "facebook_page"],
      autoFillUserId: "owner-1",
      youtubePrivacyDefault: null,
    });
    connectionsAre([
      { platform: "instagram", needsReconnect: true },
      { platform: "facebook_page", needsReconnect: true },
    ]);
    db.mediaFindMany.mockResolvedValue(
      ["a", "b"].map((id) => ({
        id,
        mimeType: "image/jpeg",
        storageLocation: `https://blob.example/${id}.jpg`,
        sizeBytes: 1000,
        createdAt: new Date("2026-12-10T00:00:00Z"),
        videoFrames: null,
      })),
    );
    db.mediaFindFirst.mockResolvedValue({ lastUsedAt: null });
    db.jobFindFirst.mockResolvedValue(null);
    db.jobFindMany.mockResolvedValue([]);
    db.jobCount.mockResolvedValue(0);
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 0,
      considered: 2,
    });
    vi.mocked(captionForRun).mockImplementation(async (_runId, id) => `Caption for ${id}`);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-b", "book", "email"]);
    expect(createPostJobForExistingMedia).not.toHaveBeenCalled();
    expect(step.outputs.book).toEqual({ booked: 0, skipped: 2 });
    expect(db.run).toMatchObject({ status: "done", postsBooked: 0, emptyTimes: 2, filesConsidered: 2 });
    // R17: a run that books nothing still emails its owners, and says why.
    expect(step.outputs.email).toEqual({ sent: 1, failed: 0 });
    const sent = vi.mocked(sendEmailOutcome).mock.calls[0][0];
    expect(sent.subject).toBe("Nothing was booked for next week for Surf Co");
    expect(sent.text).toContain("2 new files came in, but nothing was booked.");
    expect(sent.text).toContain(
      "None of the platforms ticked in Settings, Weekly auto-fill is connected. Connect one in Settings, Connections.",
    );
    expect(sent.text).toContain("Instagram needs reconnecting, so it was left out.");
    expect(sent.text).toContain("Facebook Page needs reconnecting, so it was left out.");
  });

  // R13, end to end: prepare saw one file, but a video whose stored frames hold
  // none is never shown to the AI, so the week had nothing new to post.
  it("a pool of only a video without frames is not counted: nothing is picked and the email says nothing came in", async () => {
    const actualRun = await vi.importActual<typeof import("@/server/autoFill/run")>("@/server/autoFill/run");
    vi.mocked(pickForRun).mockImplementation(actualRun.pickForRun);
    vi.mocked(bookForRun).mockImplementation(actualRun.bookForRun);
    vi.mocked(sendAutoFillEmails).mockImplementation(
      (await vi.importActual<typeof import("@/server/notifications/autoFillEmail")>("@/server/notifications/autoFillEmail"))
        .sendAutoFillEmails,
    );
    db.run = {
      id: "run1",
      workspaceId: "ws1",
      kind: "week",
      weekKey: "2026-12-21",
      periodStart: new Date("2026-12-21T06:00:00Z"),
      periodEnd: new Date("2026-12-28T06:00:00Z"),
      status: "started",
      filesConsidered: 0,
      postsBooked: 0,
      emptyTimes: 0,
      leftOutForChildren: 0,
    };
    db.workspaceFindUnique.mockResolvedValue({
      name: "Surf Co",
      autoFillEnabledAt: new Date("2026-12-01T00:00:00Z"),
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram"],
      autoFillUserId: "owner-1",
      autoFillIncludeChildren: false,
      postingSlots: [
        { day: 2, time: "09:00" },
        { day: 4, time: "09:00" },
      ],
      youtubePrivacyDefault: null,
    });
    db.mediaFindMany.mockResolvedValue([
      {
        id: "w",
        mimeType: "video/mp4",
        storageLocation: "https://blob.example/w.mp4",
        sizeBytes: 1000,
        createdAt: new Date("2026-12-10T00:00:00Z"),
        videoFrames: { durationSec: 12 },
      },
    ]);
    db.framesFindMany.mockResolvedValue([{ mediaItemId: "w", frames: [] }]);
    db.connFindMany.mockResolvedValue([{ platform: "instagram", needsReconnect: false, metadata: null }]);
    db.jobFindMany.mockResolvedValue([]);
    db.jobCount.mockResolvedValue(0);
    db.memberFindMany.mockResolvedValue([{ userId: "owner-1", user: { email: "owner@example.test", timeZone: null } }]);
    db.linkFindFirst.mockResolvedValue(null);
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ ...READY, candidates: [{ id: "w", kind: "video" }] });

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "book", "email"]);
    expect(pickBestFiles).not.toHaveBeenCalled();
    expect(step.outputs.pick).toEqual({ chosen: [], leftOutForChildren: 0, considered: 0 });
    expect(bookForRun).toHaveBeenCalledWith("run1", [], TIMES, { filesConsidered: 0, leftOutForChildren: 0 });
    expect(db.run).toMatchObject({ status: "done", postsBooked: 0, emptyTimes: 2, filesConsidered: 0 });
    expect(sendEmailOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendEmailOutcome).mock.calls[0][0].subject).toBe("No new photos or videos for Surf Co");
    expect(step.outputs.email).toEqual({ sent: 1, failed: 0 });
  });

  describe("picture posts", () => {
    const NONE = { filesConsidered: 0, leftOutForChildren: 0 };
    const EMPTY: PreparedAutoFillRun = { ...READY, candidates: [], picturePosts: true };

    it("with no new files, goes from prepare to the pictures and the email", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue(EMPTY);
      vi.mocked(makePicturePosts).mockResolvedValue({ booked: 2 });

      const { step, result } = await runWeek();

      expect(step.order).toEqual(["prepare", "picture-posts", "email"]);
      expect(makePicturePosts).toHaveBeenCalledWith("run1", NONE, TIMES);
      expect(sendAutoFillEmails).toHaveBeenCalledWith("run1");
      expect(result).toMatchObject({ booked: 2 });
    });

    it("after the photos: between the booking and the email, with the run's counts", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue({ ...READY, picturePosts: true });
      vi.mocked(pickForRun).mockResolvedValue({ chosen: [{ id: "a", mayShowChild: false }], leftOutForChildren: 1, considered: 2 });
      vi.mocked(captionForRun).mockResolvedValue("Caption for a");
      vi.mocked(makePicturePosts).mockResolvedValue({ booked: 3 });

      const { step, result } = await runWeek();

      expect(step.order).toEqual(["prepare", "pick", "caption-a", "book", "picture-posts", "email"]);
      expect(makePicturePosts).toHaveBeenCalledWith("run1", { filesConsidered: 2, leftOutForChildren: 1 }, TIMES);
      expect(result).toMatchObject({ booked: 3 });
    });

    it("a run prepared before the release has no picturePosts and goes on as before", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
      vi.mocked(pickForRun).mockResolvedValue({ chosen: [], leftOutForChildren: 0, considered: 2 });

      const { step } = await runWeek();

      expect(step.order).toEqual(["prepare", "pick", "book", "email"]);
      expect(makePicturePosts).not.toHaveBeenCalled();
      expect(sendAutoFillEmails).toHaveBeenCalledWith("run1");
    });

    it("tells the email why there is no picture", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue(EMPTY);
      vi.mocked(makePicturePosts).mockResolvedValue({ booked: 0, reason: "no_source" });

      await runWeek();

      expect(sendAutoFillEmails).toHaveBeenCalledWith("run1", { noPicture: "no_source" });
    });

    it("auto-fill turned off meanwhile: no email, unless the run holds posts to announce", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue(EMPTY);
      vi.mocked(makePicturePosts).mockResolvedValue({ booked: 0, reason: "off" });
      const { step, result } = await runWeek();
      expect(step.order).toEqual(["prepare", "picture-posts"]);
      expect(result).toEqual({ autoFillRunId: "run1", booked: 0, skipped: "off" });

      vi.mocked(makePicturePosts).mockResolvedValue({ booked: 1, reason: "off" });
      expect((await runWeek()).step.order).toEqual(["prepare", "picture-posts", "email"]);
    });

    it("a step that fails sends no email: the failure handler takes over", async () => {
      vi.mocked(prepareAutoFillRun).mockResolvedValue(EMPTY);
      vi.mocked(makePicturePosts).mockRejectedValue(new Error("The AI could not write the picture posts."));

      await expect(runWeek()).rejects.toThrow("could not write");
      expect(sendAutoFillEmails).not.toHaveBeenCalled();
    });
  });

  describe("when a run fails", () => {
    function failure(data: unknown) {
      return {
        event: {
          name: "inngest/function.failed",
          data: {
            function_id: "vibe-socials-auto-fill-run",
            run_id: "r1",
            error: { name: "Error", message: "pick failed" },
            event: { name: AUTO_FILL_RUN_EVENT, data },
          },
        },
        error: new Error("pick failed"),
      };
    }

    it("marks the run failed and, when it says so, sends the could-not-fill email in its own step", async () => {
      vi.mocked(markRunFailed).mockResolvedValue({ sendCouldNotFill: true, runId: "run1" });
      const step = fakeStep();

      await failAutoFillRun({ ...failure(WEEK_DATA), step });

      expect(markRunFailed).toHaveBeenCalledWith(WEEK_DATA, expect.any(Date));
      expect(step.order).toEqual(["mark-failed", "email-could-not-fill"]);
      expect(sendAutoFillEmails).toHaveBeenCalledWith("run1", { couldNotFill: true });
    });

    // Review 2026-12-25: a workspace whose only new files are damaged was told to try again.
    it("tells the email when the AI could read none of the files", async () => {
      vi.mocked(markRunFailed).mockResolvedValue({ sendCouldNotFill: true, runId: "run1" });

      await failAutoFillRun({
        ...failure(WEEK_DATA),
        error: new Error("The AI could read none of the files. OpenAI could not rank the files (status 400)."),
        step: fakeStep(),
      });

      expect(sendAutoFillEmails).toHaveBeenCalledWith("run1", { couldNotFill: true, noneReadable: true });
    });

    it("sends nothing when the run may still be tried again", async () => {
      vi.mocked(markRunFailed).mockResolvedValue({ sendCouldNotFill: false, runId: "run1" });
      const step = fakeStep();

      await failAutoFillRun({ ...failure(WEEK_DATA), step });

      expect(step.order).toEqual(["mark-failed"]);
      expect(sendAutoFillEmails).not.toHaveBeenCalled();
    });

    it("does nothing (but logs) for an event without a workspace", async () => {
      const step = fakeStep();
      vi.spyOn(console, "error").mockImplementation(() => {});

      await failAutoFillRun({ ...failure({ kind: "week" }), step });

      expect(markRunFailed).not.toHaveBeenCalled();
      expect(step.order).toEqual([]);
    });
  });
});
