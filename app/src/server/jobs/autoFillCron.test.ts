import { beforeEach, describe, expect, it, vi } from "vitest";

// The two functions' wiring. The run's logic has its own suite
// (server/autoFill/run.test.ts); here prepare, pick and the captions are
// canned, while the booking and the email run for real on a fake database so
// the "nothing could be booked" path is shown end to end. No database,
// Resend or Inngest is reached.
const db = vi.hoisted(() => ({
  run: {} as Record<string, unknown>,
  workspaceFindUnique: vi.fn(),
  connFindMany: vi.fn(),
  mediaFindMany: vi.fn(),
  mediaFindFirst: vi.fn(),
  jobFindFirst: vi.fn(),
  jobFindMany: vi.fn(),
  jobCount: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    autoFillRun: {
      findUnique: vi.fn(async () => db.run),
      update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(db.run, data)),
    },
    workspace: { findUnique: db.workspaceFindUnique },
    socialConnection: { findMany: db.connFindMany },
    mediaItem: { findMany: db.mediaFindMany, findFirst: db.mediaFindFirst },
    postJob: { findFirst: db.jobFindFirst, findMany: db.jobFindMany, count: db.jobCount },
  },
}));
vi.mock("@vercel/blob", () => ({ del: vi.fn() }));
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
import { sendAutoFillEmails } from "@/server/notifications/autoFillEmail";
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
  nothingCameIn: false,
};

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

  it("starts one run per due workspace, its event id naming the week and the attempt", async () => {
    vi.mocked(collectAutoFillDue).mockResolvedValue([
      { workspaceId: "ws1", weekKey: "2026-12-21", attempt: 1 },
      { workspaceId: "ws2", weekKey: "2026-12-21", attempt: 3 },
    ]);
    const step = fakeStep();

    await handlerOf(autoFillDaily)({ event: {}, step, runId: "d1" });

    expect(step.order).toEqual(["collect", "sendEvent:start-runs"]);
    expect(step.sendEvent).toHaveBeenCalledWith("start-runs", [
      { id: "auto-fill/ws1/2026-12-21/1", name: "autofill/run.requested", data: { workspaceId: "ws1", kind: "week", weekKey: "2026-12-21" } },
      { id: "auto-fill/ws2/2026-12-21/3", name: "autofill/run.requested", data: { workspaceId: "ws2", kind: "week", weekKey: "2026-12-21" } },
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
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 1,
    });
    vi.mocked(captionForRun).mockImplementation(async (_runId, id) => `Caption for ${id}`);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-b", "book", "email"]);
    expect(prepareAutoFillRun).toHaveBeenCalledWith(WEEK_DATA, expect.any(Date));
    expect(pickForRun).toHaveBeenCalledWith("run1");
    // Each caption is written avoiding the ones before it.
    expect(captionForRun).toHaveBeenNthCalledWith(1, "run1", "a", []);
    expect(captionForRun).toHaveBeenNthCalledWith(2, "run1", "b", ["Caption for a"]);
    expect(bookForRun).toHaveBeenCalledWith(
      "run1",
      [
        { mediaItemId: "a", caption: "Caption for a" },
        { mediaItemId: "b", caption: "Caption for b" },
      ],
      TIMES,
      { filesConsidered: 2, leftOutForChildren: 1 },
    );
    expect(sendAutoFillEmails).toHaveBeenCalledWith("run1");
  });

  it("a caption that could not be written is passed on as nothing and not avoided", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue(READY);
    vi.mocked(pickForRun).mockResolvedValue({
      chosen: [
        { id: "a", mayShowChild: false },
        { id: "b", mayShowChild: false },
      ],
      leftOutForChildren: 0,
    });
    vi.mocked(captionForRun).mockResolvedValueOnce(null).mockResolvedValueOnce("Caption for b");

    await runWeek();

    expect(captionForRun).toHaveBeenNthCalledWith(2, "run1", "b", []);
    expect(vi.mocked(bookForRun).mock.calls[0][1]).toEqual([
      { mediaItemId: "a", caption: null },
      { mediaItemId: "b", caption: "Caption for b" },
    ]);
  });

  it("when nothing came in, goes straight from prepare to the email", async () => {
    vi.mocked(prepareAutoFillRun).mockResolvedValue({ ...READY, candidates: [], nothingCameIn: true });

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

  it("with every ticked platform needing reconnecting, books nothing and the email sends nothing", async () => {
    vi.mocked(bookForRun).mockImplementation((await vi.importActual<typeof import("@/server/autoFill/run")>("@/server/autoFill/run")).bookForRun);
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
      autoFillTimeZone: "America/Chicago",
      autoFillPlatforms: ["instagram", "facebook_page"],
      autoFillUserId: "owner-1",
      youtubePrivacyDefault: null,
    });
    const connections = [
      { platform: "instagram", needsReconnect: true },
      { platform: "facebook_page", needsReconnect: true },
    ];
    db.connFindMany.mockImplementation(async ({ where }: { where: { needsReconnect?: boolean } }) =>
      connections
        .filter((c) => where.needsReconnect === undefined || c.needsReconnect === where.needsReconnect)
        .map((c) => ({ platform: c.platform })),
    );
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
    });
    vi.mocked(captionForRun).mockImplementation(async (_runId, id) => `Caption for ${id}`);

    const { step } = await runWeek();

    expect(step.order).toEqual(["prepare", "pick", "caption-a", "caption-b", "book", "email"]);
    expect(createPostJobForExistingMedia).not.toHaveBeenCalled();
    expect(step.outputs.book).toEqual({ booked: 0, skipped: 2 });
    expect(db.run).toMatchObject({ status: "done", postsBooked: 0, emptyTimes: 2, filesConsidered: 2 });
    expect(step.outputs.email).toEqual({ sent: 0, failed: 0 });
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
