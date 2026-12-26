import { NonRetriableError } from "inngest";
import { Prisma, type Platform } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildCaptionWithFooter } from "@/lib/captionFooter";
import { buildPlatformPreview } from "@/lib/platformPreview";
import { logger } from "@/lib/logger";
import { openTokenFields, sealSecret } from "@/lib/tokenCrypto";
import { notReachedMessage } from "@/lib/publishFailureText";
import { nextPacificMidnight, rateLimitedError } from "@/server/platforms/rateLimited";
import { instagramClient } from "@/server/platforms/instagramClient";
import { youtubeClient } from "@/server/platforms/youtubeClient";
import { computeTweetText } from "@/server/platforms/xClient";
import { PUBLISH_STEP_BUDGET_MS } from "@/server/platforms/publishBudget";
import type { PublishContext } from "@/server/platforms/types";

// Handler-level tests for the publish pipeline's Inngest functions. vitest
// hoists vi.mock above the imports: every module inngest-functions.ts pulls in
// that touches `@/lib/db` receives this mock, and no platform API is called —
// getPlatformClient returns a stub client whose publishVideo records its ctx.
const db = vi.hoisted(() => ({
  memberFindMany: vi.fn(),
  postJobFindUnique: vi.fn(),
  postJobFindMany: vi.fn(),
  postJobUpdate: vi.fn(),
  postJobUpdateMany: vi.fn(),
  userFindUnique: vi.fn(),
  workspaceFindUnique: vi.fn(),
  mediaItemFindUnique: vi.fn(),
  connectionFindMany: vi.fn(),
  connectionFindUnique: vi.fn(),
  resultFindMany: vi.fn(),
  resultFindUnique: vi.fn(),
  resultUpdate: vi.fn(),
  resultUpdateMany: vi.fn(),
  /** The `SELECT ... FOR UPDATE` row lock of the finalize recompute. */
  executeRaw: vi.fn(),
  /** F1 H2: the finalize's media last-use stamp (no job row by default: nothing stamped). */
  stampJobFindUnique: vi.fn(),
  mediaItemUpdateMany: vi.fn(),
  /** R5-security M1: an X success's usage row, written with the result. */
  usageCreateMany: vi.fn(),
}));
const {
  getPlatformClientMock,
  failPendingMock,
  failIfStaleMock,
  recomputeSpy,
  releaseSpy,
  releaseContinuationSpy,
  uploadStateMocks,
  consumeSlotMock,
  exhaustBudgetMock,
  deliverNotificationMock,
  healResultWorkspaceIdsMock,
  checkXLimitMock,
  checkYoutubeLimitMock,
  stampMediaSpy,
  finishSpy,
} = vi.hoisted(() => ({
  stampMediaSpy: vi.fn(),
  finishSpy: vi.fn(),
  getPlatformClientMock: vi.fn(),
  failPendingMock: vi.fn(),
  failIfStaleMock: vi.fn(),
  recomputeSpy: vi.fn(),
  /** Wraps the real releaseClaimForDeferral so its calls can be asserted. */
  releaseSpy: vi.fn(),
  /** Wraps the real releaseClaimForContinuation the same way. */
  releaseContinuationSpy: vi.fn(),
  /** Wraps the real createUploadStateStore; `real` is filled in by the module mock. */
  uploadStateMocks: { createStore: vi.fn(), real: undefined as unknown },
  consumeSlotMock: vi.fn(),
  exhaustBudgetMock: vi.fn(),
  deliverNotificationMock: vi.fn(),
  healResultWorkspaceIdsMock: vi.fn(),
  checkXLimitMock: vi.fn(),
  checkYoutubeLimitMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    postJob: {
      findUnique: db.postJobFindUnique,
      findMany: db.postJobFindMany,
      update: db.postJobUpdate,
      updateMany: db.postJobUpdateMany,
    },
    user: { findUnique: db.userFindUnique },
    workspace: { findUnique: db.workspaceFindUnique },
    workspaceMember: { findMany: db.memberFindMany },
    mediaItem: { findUnique: db.mediaItemFindUnique },
    socialConnection: { findMany: db.connectionFindMany, findUnique: db.connectionFindUnique },
    postJobResult: {
      findMany: db.resultFindMany,
      findUnique: db.resultFindUnique,
      update: db.resultUpdate,
      updateMany: db.resultUpdateMany,
    },
    usageEvent: { createMany: db.usageCreateMany },
    // The finalize steps recompute the job's status in a row-locked transaction
    // (failPendingResults.ts); its client reads and writes through the same mocks.
    // An array is a batch (the X success with its usage row, resultClaim.ts).
    $transaction: (callback: ((tx: unknown) => unknown) | Promise<unknown>[]) =>
      Array.isArray(callback) ? Promise.all(callback) : callback({
        $executeRaw: db.executeRaw,
        postJobResult: { findMany: db.resultFindMany },
        postJob: { update: db.postJobUpdate, findUnique: db.stampJobFindUnique },
        mediaItem: { updateMany: db.mediaItemUpdateMany },
      }),
  },
}));
vi.mock("@/server/platforms", () => ({ getPlatformClient: getPlatformClientMock }));
// Usage limits (2026-11-10): the counts and the owners' email have their own
// suite (workspaceUsage.test.ts); here only where the platform step checks.
vi.mock("@/server/usage/workspaceUsage", () => ({
  checkXMonthlyLimit: checkXLimitMock,
  checkYoutubeDailyLimit: checkYoutubeLimitMock,
}));
// The YouTube upload budget is a database counter (its own suite covers it).
vi.mock("@/server/platforms/youtubeQuota", () => ({
  consumeYouTubeUploadSlot: consumeSlotMock,
  exhaustYouTubeUploadBudget: exhaustBudgetMock,
}));
// The claim helpers stay REAL (against the mocked prisma); only the releases are
// wrapped in spies so the deferral / continuation they record can be asserted.
vi.mock("@/server/jobs/resultClaim", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/jobs/resultClaim")>();
  releaseSpy.mockImplementation(actual.releaseClaimForDeferral);
  releaseContinuationSpy.mockImplementation(actual.releaseClaimForContinuation);
  return {
    ...actual,
    releaseClaimForDeferral: releaseSpy,
    releaseClaimForContinuation: releaseContinuationSpy,
  };
});
// The upload-state store stays REAL (against the mocked prisma, its own suite
// covers it); the factory is wrapped so a test can see which store each step
// built, or swap in an in-memory one.
vi.mock("@/server/jobs/uploadState", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/jobs/uploadState")>();
  uploadStateMocks.real = actual.createUploadStateStore;
  uploadStateMocks.createStore.mockImplementation(actual.createUploadStateStore);
  return { ...actual, createUploadStateStore: uploadStateMocks.createStore };
});
vi.mock("@vercel/blob", () => ({ del: vi.fn() }));
// R82-OP: a refusal of the way we call a platform tells the operator (operatorNotice.test.ts covers the send).
const notifyOperatorMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/server/notifications/operatorNotice", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/notifications/operatorNotice")>()),
  notifyOperator: notifyOperatorMock,
}));
// The hourly workspace heal has its own suite (resultWorkspaceHeal.test.ts); the
// sweep tests only need to see when it runs and how its failure is handled.
vi.mock("@/server/jobs/resultWorkspaceHeal", () => ({
  RESULT_WORKSPACE_HEAL_BATCH: 1000,
  healResultWorkspaceIds: healResultWorkspaceIdsMock,
}));
// The email builder / Resend transport have their own suites; sendNotification's
// job is the Inngest options and the step boundary.
vi.mock("@/server/notifications/postOutcomeEmail", () => ({
  deliverPostOutcomeNotification: deliverNotificationMock,
}));
// failPendingPostJobResults is stubbed (its own suite covers it); the locked
// recompute stays REAL but is wrapped in a spy, so the finalize steps' calls to
// it can be asserted while their DB reads and writes still run against the mocks.
vi.mock("@/server/jobs/failPendingResults", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/jobs/failPendingResults")>();
  recomputeSpy.mockImplementation(actual.recomputeAndStorePostJobStatus);
  return {
    ...actual,
    failPendingPostJobResults: failPendingMock,
    failPendingResultsIfStillStale: failIfStaleMock,
    recomputeAndStorePostJobStatus: recomputeSpy,
    // Follow-up 3: the stale sweep stamps media through the shared helper.
    stampPostMediaLastUsed: stampMediaSpy,
    // Review round 2, item 6: the stale sweep ends jobs through finishPostJob.
    finishPostJob: finishSpy,
  };
});

import { EmailRetryableError } from "@/server/notifications/email";
import {
  connectionGoneFailure,
  PUBLISH_STALLED_FAILURE,
  RECOMPUTE_TX_MAX_WAIT_MS,
  RECOMPUTE_TX_TIMEOUT_MS,
} from "./failPendingResults";
import { prisma } from "@/lib/db";
import {
  failInterruptedPublishRun,
  failInterruptedRetryRun,
  publishToAllPlatforms,
  retryPlatforms,
  sendNotification,
  stalePostJobSweep,
} from "./inngest-functions";
import { PUBLISH_PRIORITY, publishConcurrency } from "./publishFlowControl";
import { STALE_AFTER_MS } from "./stalePostJobs";

const WORKSPACE = { id: "ws-1", companyWebsite: null, defaultHashtags: "#brand" };

type HandlerArgs = {
  event: { name: string; data: Record<string, unknown> };
  step: FakeStep;
  /** The Inngest run id (the identity a platform step claims its result under). */
  runId?: string;
};
type FakeStep = ReturnType<typeof fakeStep>;

/**
 * Minimal stand-in for Inngest's `step`: runs each step inline and
 * JSON-round-trips its output the way Inngest's memoization does (Dates come
 * back as strings), so a step that leaks a non-serializable value shows up here.
 */
function fakeStep() {
  /** `run:<id>` / `sleepUntil:<id>` / `sendEvent:<id>` in call order. */
  const order: string[] = [];
  /** Each `step.run` output by step id (what Inngest memoizes). */
  const outputs: Record<string, unknown> = {};
  return {
    order,
    outputs,
    run: vi.fn(async (id: string, cb: () => unknown) => {
      order.push(`run:${id}`);
      const out = await cb();
      const stored = out === undefined ? undefined : JSON.parse(JSON.stringify(out));
      outputs[id] = stored;
      return stored;
    }),
    // Durable sleeps return at once: nothing here waits on a clock.
    sleepUntil: vi.fn(async (id: string) => {
      order.push(`sleepUntil:${id}`);
    }),
    sendEvent: vi.fn(async (id: string) => {
      order.push(`sendEvent:${id}`);
      return { ids: [] as string[] };
    }),
  };
}

/**
 * The function's handler. `fn` is private in Inngest's types but plain at
 * runtime. Runs as `run-1` unless a test passes its own `runId`.
 */
function handlerOf(fn: unknown): (args: HandlerArgs) => Promise<unknown> {
  const handler = (fn as { fn: (args: HandlerArgs) => Promise<unknown> }).fn;
  return (args) => handler({ runId: "run-1", ...args });
}

function connectionRow(platform: Platform) {
  return {
    id: `conn-${platform}`,
    platform,
    userId: "user-1",
    workspaceId: WORKSPACE.id,
    accessToken: "token",
    refreshToken: null,
    expiresAt: null,
    needsReconnect: false,
    metadata: null,
  };
}

let publishCtxs: PublishContext[];

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  getPlatformClientMock.mockReset();
  failPendingMock.mockReset();
  failIfStaleMock.mockReset();
  recomputeSpy.mockClear();
  releaseSpy.mockClear();
  releaseContinuationSpy.mockClear();
  uploadStateMocks.createStore.mockReset();
  uploadStateMocks.createStore.mockImplementation(
    uploadStateMocks.real as (...args: unknown[]) => unknown,
  );
  consumeSlotMock.mockReset();
  exhaustBudgetMock.mockReset();
  // The YouTube upload budget is open unless a test closes it.
  consumeSlotMock.mockResolvedValue({ allowed: true });
  exhaustBudgetMock.mockResolvedValue(undefined);
  // The workspace's own limits are open unless a test reaches them.
  checkXLimitMock.mockReset();
  checkYoutubeLimitMock.mockReset();
  checkXLimitMock.mockResolvedValue(null);
  checkYoutubeLimitMock.mockResolvedValue(null);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  publishCtxs = [];
  getPlatformClientMock.mockImplementation(() => ({
    publishVideo: vi.fn(async (ctx: PublishContext) => {
      publishCtxs.push(ctx);
      return { externalPostId: `ext-${ctx.socialConnection.platform}` };
    }),
  }));

  db.userFindUnique.mockResolvedValue({ id: "user-1" });
  db.workspaceFindUnique.mockResolvedValue(WORKSPACE);
  db.connectionFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    Promise.resolve(connectionRow(where.id.replace("conn-", "") as Platform)),
  );
  db.resultUpdate.mockResolvedValue({});
  // Every platform step first claims its result with one conditional
  // updateMany (resultClaim.ts); by default the claim is won. (A repoint write
  // also goes through updateMany and ignores the count.)
  db.resultUpdateMany.mockResolvedValue({ count: 1 });
  // Read back only when a claim is lost (claimResult) and, on a retry, for the
  // result's current connection; by default an unclaimed `pending` row.
  db.resultFindUnique.mockResolvedValue({ status: "pending", claimRunId: null });
  db.postJobUpdate.mockResolvedValue({});
});

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Result rows: `select: { id, platform, ... }` lookups get ids (each pointing at
 * its platform's current connection); status lookups get statuses.
 */
function stubResults(platforms: Platform[], status: "success" | "failed" = "success") {
  db.resultFindMany.mockImplementation(({ select }: { select: Record<string, boolean> }) =>
    Promise.resolve(
      select.platform
        ? platforms.map((p) => ({ id: `result-${p}`, platform: p, socialConnectionId: `conn-${p}` }))
        : platforms.map(() => ({ status })),
    ),
  );
}

function ctxFor(platform: Platform): PublishContext {
  const ctx = publishCtxs.find((c) => c.socialConnection.platform === platform);
  if (!ctx) throw new Error(`no publish for ${platform}`);
  return ctx;
}

describe("retryPlatforms — caption source (Task 4 item 1)", () => {
  const media = {
    id: "media-1",
    baseCaption: "Caption from the original upload",
    perPlatformOverrides: { x: "media-level X override" },
    deletedAt: null,
    mimeType: "video/mp4",
  };

  function retry(platforms: Platform[]) {
    return handlerOf(retryPlatforms)({
      event: {
        name: "post/retry.requested",
        data: { postJobId: "job-1", userId: "user-1", platforms },
      },
      step: fakeStep(),
    });
  }

  beforeEach(() => {
    db.mediaItemFindUnique.mockResolvedValue(media);
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-x", platform: "x" },
      { id: "conn-youtube", platform: "youtube" },
    ]);
    stubResults(["x", "youtube"]);
  });

  it("re-publishes the JOB's own caption and overrides, not the shared media item's", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: "media-1",
      baseCaption: "Typed for this post",
      perPlatformOverrides: { x: "job-level X override" },
      publishMetadata: null,
    });

    await retry(["x", "youtube"]);

    expect(ctxFor("x").caption).toBe(buildCaptionWithFooter("job-level X override", WORKSPACE));
    expect(ctxFor("youtube").caption).toBe(buildCaptionWithFooter("Typed for this post", WORKSPACE));
    // YouTube's title source (no footer) is the job's caption too.
    expect(ctxFor("youtube").baseCaption).toBe("Typed for this post");
  });

  it("falls back to the media item for a legacy job with no snapshot", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: "media-1",
      baseCaption: null,
      perPlatformOverrides: null,
      publishMetadata: null,
    });

    await retry(["x", "youtube"]);

    expect(ctxFor("x").caption).toBe(buildCaptionWithFooter("media-level X override", WORKSPACE));
    expect(ctxFor("youtube").baseCaption).toBe("Caption from the original upload");
  });

  // Fix round 1 (review IMPORTANT #1): the job's snapshot is a unit — its
  // caption with null overrides means "no overrides", never the media item's.
  it("does not re-publish the media item's overrides for a job whose snapshot has none", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: "media-1",
      baseCaption: "Typed for this post",
      perPlatformOverrides: null,
      publishMetadata: null,
    });

    await retry(["x"]);

    expect(ctxFor("x").caption).toBe(buildCaptionWithFooter("Typed for this post", WORKSPACE));
  });
});

describe("publishToAllPlatforms — YouTube title source (Task 4 item 1)", () => {
  it("hands the post's base caption (from the event) to the client for the title", async () => {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({
      id: "media-1",
      baseCaption: "Caption from the original upload",
      deletedAt: null,
    });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-youtube", platform: "youtube" }]);
    stubResults(["youtube"]);

    await handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: {
          postJobId: "job-1",
          userId: "user-1",
          mediaItemId: "media-1",
          baseCaption: "Typed for this post",
          perPlatformOverrides: null,
        },
      },
      step: fakeStep(),
    });

    expect(ctxFor("youtube").baseCaption).toBe("Typed for this post");
    expect(ctxFor("youtube").caption).toBe(buildCaptionWithFooter("Typed for this post", WORKSPACE));
  });
});

// Task 4 items 7 + 10: each platform step gets ONE deadline, stamped before
// its first attempt, which every in-step retry shares.
describe("publishToPlatform — per-step deadline (Task 4 items 7 + 10)", () => {
  it("stamps a deadline PUBLISH_STEP_BUDGET_MS after the step starts and hands it to the client", async () => {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);

    const before = Date.now();
    await handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step: fakeStep(),
    });
    const after = Date.now();

    const { deadline } = ctxFor("x");
    expect(deadline).toBeGreaterThanOrEqual(before + PUBLISH_STEP_BUDGET_MS);
    expect(deadline).toBeLessThanOrEqual(after + PUBLISH_STEP_BUDGET_MS);
  });

  it("every in-step retry of the same step shares that one deadline", async () => {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
    const deadlines: Array<number | undefined> = [];
    getPlatformClientMock.mockImplementation(() => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        deadlines.push(ctx.deadline);
        if (deadlines.length === 1) throw Object.assign(new Error("busy"), { status: 503 });
        return { externalPostId: "ext-x" };
      }),
    }));
    vi.useFakeTimers();

    const run = handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step: fakeStep(),
    });
    await vi.advanceTimersByTimeAsync(2_000); // the 2s in-step backoff
    await run;
    vi.useRealTimers();

    expect(deadlines).toHaveLength(2);
    expect(deadlines[0]).toEqual(expect.any(Number));
    expect(deadlines[1]).toBe(deadlines[0]);
  });
});

/** What claiming a result writes: the claim itself, and the end of any deferral. */
const CLAIM_DATA = (runId: string) => ({
  claimRunId: runId,
  claimedAt: expect.any(Date),
  deferredUntil: null,
  errorCode: null,
  errorMessage: null,
});

/** Every `postJobResult.update` data payload, in call order. */
function resultWrites(): Array<Record<string, unknown>> {
  return db.resultUpdate.mock.calls.map((c) => (c[0] as { data: Record<string, unknown> }).data);
}

const HEARTBEAT = { postJob: { update: { updatedAt: expect.any(Date) } } };
/** A finalized result drops its saved upload state (uploadState.ts), whichever way it ended. */
const CLEARS_STATE = { uploadState: Prisma.DbNull };

// Task 4 item 6: the stale sweep (6h) and the stuck-in_progress reconciler
// (2h) judge progress by PostJob.updatedAt, but platform steps only wrote
// PostJobResult — so a slow-but-alive run never touched its job row. Every
// finalized result now bumps the job's updatedAt in the same nested write.
describe("publish heartbeat — finalizing a result bumps PostJob.updatedAt (Task 4 item 6)", () => {
  function publish(platforms: Platform[]) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(
      platforms.map((p) => ({ id: `conn-${p}`, platform: p })),
    );
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step: fakeStep(),
    });
  }

  it("on success", async () => {
    await publish(["x"]);
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "success", externalPostId: "ext-x", ...HEARTBEAT }),
    ]);
  });

  it("on a platform failure", async () => {
    getPlatformClientMock.mockImplementation(() => ({
      publishVideo: vi.fn(async () => {
        throw Object.assign(new Error("nope"), { code: "X_TWEET_FAILED", status: 403 });
      }),
    }));
    await publish(["x"]);
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "failed", errorCode: "X_TWEET_FAILED", ...HEARTBEAT }),
    ]);
  });

  it("when no client exists, the connection is gone, or it needs a reconnect", async () => {
    getPlatformClientMock.mockImplementation((platform: Platform) =>
      platform === "x" ? null : { publishVideo: vi.fn() },
    );
    db.connectionFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === "conn-youtube" ? null : { ...connectionRow("linkedin"), needsReconnect: true },
      ),
    );

    await publish(["x", "youtube", "linkedin"]);

    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "failed", errorCode: "CLIENT_NOT_FOUND", ...HEARTBEAT }),
      expect.objectContaining({ status: "failed", errorCode: "CONNECTION_GONE", ...HEARTBEAT }),
      expect.objectContaining({ status: "failed", errorCode: "RECONNECT_REQUIRED", ...HEARTBEAT }),
    ]);
  });

  it("when a retried platform has lost its connection", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null });
    db.connectionFindMany.mockResolvedValue([]);
    stubResults(["x"]);

    await handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
      step: fakeStep(),
    });

    // R59 publishing-flow L1: no connection is CONNECTION_GONE, as prepare writes.
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "failed", errorCode: "CONNECTION_GONE", ...HEARTBEAT }),
    ]);
  });
});

// Task 4 items 7 + 9: both publish functions are `retries: 0`. When a run dies
// (a step killed at Vercel's 300s cap, a thrown step), the platforms not yet
// attempted stayed `pending` and the job looked "publishing" for ~2h. An
// Inngest onFailure handler now fails them via the shared
// failPendingPostJobResults helper (which also recomputes the job status).
describe("onFailure — interrupted publish runs (Task 4 items 7 + 9)", () => {
  it.each([
    ["publishToAllPlatforms", publishToAllPlatforms, "publish-to-all-platforms", failInterruptedPublishRun],
    // Fix round 1 (ruling R8b): the retry run has its OWN, platform-scoped handler.
    ["retryPlatforms", retryPlatforms, "retry-platforms", failInterruptedRetryRun],
  ] as const)("%s registers a failure handler for its own function id", (_name, fn, id, handler) => {
    // getConfig is what Inngest's serve() registers; private in the SDK's
    // types, public at runtime.
    const { getConfig } = fn as unknown as {
      getConfig(opts: { baseUrl: URL; appPrefix: string }): Array<{ id: string; triggers: unknown }>;
    };
    const config = getConfig.call(fn, {
      baseUrl: new URL("https://app.example/api/inngest"),
      appPrefix: "vibe-socials",
    });
    const failure = config.find((c) => c.id === `vibe-socials-${id}-failure`);
    expect(failure?.triggers).toEqual([
      { event: "inngest/function.failed", expression: `event.data.function_id == 'vibe-socials-${id}'` },
    ]);
    // ...and it is THIS module's handler.
    expect((fn as unknown as { onFailureFn?: unknown }).onFailureFn).toBe(handler);
  });

  function failureEvent(data: Record<string, unknown>) {
    return {
      name: "inngest/function.failed",
      data: {
        function_id: "vibe-socials-publish-to-all-platforms",
        run_id: "run-1",
        error: { name: "Error", message: "step timed out" },
        event: { name: "post/publish.requested", data },
      },
    };
  }

  // Review 2: a job closed here is announced like a finished run (a memoized
  // step), so a run whose retries were all killed still emails once; the email
  // is keyed on the job's attempt, so any other notice of it dedupes.
  it.each([
    ["publish", failInterruptedPublishRun, { postJobId: "job-9", userId: "user-1" }],
    ["retry", failInterruptedRetryRun, { postJobId: "job-9", userId: "user-1", platforms: ["x"] }],
  ] as const)("a %s run whose job it closed sends notification.requested once", async (_kind, handler, data) => {
    failPendingMock.mockResolvedValue({ failedCount: 1, unconfirmedCount: 0, status: "failed" });
    const step = fakeStep();

    await handler({ event: failureEvent(data), error: new Error("step timed out"), step });

    expect(step.sendEvent).toHaveBeenCalledTimes(1);
    expect(step.sendEvent).toHaveBeenCalledWith("notify-outcome-after-failure", {
      id: "notify-failed-job-9-run-1",
      name: "notification.requested",
      data: { userId: "user-1", postJobId: "job-9" },
    });
  });

  it("sends nothing while the job is still publishing (another run owns its other platforms)", async () => {
    failPendingMock.mockResolvedValue({ failedCount: 1, unconfirmedCount: 0, status: "in_progress" });
    const step = fakeStep();

    await failInterruptedRetryRun({
      event: failureEvent({ postJobId: "job-9", userId: "user-1", platforms: ["x"] }),
      error: new Error("boom"),
      step,
    });

    expect(step.sendEvent).not.toHaveBeenCalled();
  });

  it("a failed send is logged; the cleanup still stands", async () => {
    failPendingMock.mockResolvedValue({ failedCount: 1, unconfirmedCount: 0, status: "failed" });
    const step = fakeStep();
    step.sendEvent.mockRejectedValueOnce(new Error("send failed"));

    await expect(
      failInterruptedPublishRun({ event: failureEvent({ postJobId: "job-9", userId: "user-1" }), error: new Error("x"), step }),
    ).resolves.toBeUndefined();
    expect(failPendingMock).toHaveBeenCalledTimes(1);
  });

  it("fails the job's still-pending results with PUBLISH_INTERRUPTED via the shared helper", async () => {
    failPendingMock.mockResolvedValue({ failedCount: 2, status: "completed" });

    await failInterruptedPublishRun({
      event: failureEvent({ postJobId: "job-9", userId: "user-1" }),
      error: new Error("step timed out"),
      step: fakeStep(),
    });

    expect(failPendingMock).toHaveBeenCalledTimes(1);
    expect(failPendingMock).toHaveBeenCalledWith("job-9", {
      errorCode: "PUBLISH_INTERRUPTED",
      errorMessage: "Publishing was interrupted. Please retry.",
    });
  });

  it("does nothing (but logs) when the failed event carries no postJobId", async () => {
    await failInterruptedPublishRun({ event: failureEvent({}), error: new Error("boom"), step: fakeStep() });
    expect(failPendingMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });

  // Fix round 1 (ruling R8b): a dead retry run fails ONLY the platforms its
  // own event re-queued. The original publish run (or another retry) may
  // still own the job's other pending results; failing those would let the
  // user retry a platform that is still being published -> double post.
  it("a failed retry run fails only the pending results of ITS OWN platforms", async () => {
    failPendingMock.mockResolvedValue({ failedCount: 1, status: "in_progress" });

    await failInterruptedRetryRun({
      event: failureEvent({ postJobId: "job-9", userId: "user-1", platforms: ["x", "tiktok"] }),
      error: new Error("step timed out"),
      step: fakeStep(),
    });

    expect(failPendingMock).toHaveBeenCalledTimes(1);
    expect(failPendingMock).toHaveBeenCalledWith(
      "job-9",
      { errorCode: "PUBLISH_INTERRUPTED", errorMessage: "Publishing was interrupted. Please retry." },
      { platforms: ["x", "tiktok"] },
    );
  });

  it.each([
    ["no platforms field", { postJobId: "job-9" }],
    ["an empty platforms list", { postJobId: "job-9", platforms: [] }],
    ["no postJobId", { platforms: ["x"] }],
  ])("a failed retry run with %s touches nothing (but logs)", async (_label, data) => {
    await failInterruptedRetryRun({ event: failureEvent(data), error: new Error("boom"), step: fakeStep() });
    expect(failPendingMock).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalled();
  });
});

/**
 * Make one result's claim fail the way the database would: the conditional
 * claim write (resultClaim.ts) matches nothing, and the row then reads back as
 * `row` (null = the row is gone). Every other result is claimed normally.
 */
function loseClaimFor(
  resultId: string,
  row: { status: string; claimRunId: string | null } | null,
) {
  db.resultUpdateMany.mockImplementation(({ where }: { where: { id: string } }) =>
    Promise.resolve({ count: where.id === resultId ? 0 : 1 }),
  );
  db.resultFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
    Promise.resolve(
      where.id === resultId ? row : { status: "pending", claimRunId: null, socialConnectionId: null },
    ),
  );
}

/** The claim writes of this test (result id + the run that claimed), in call order. */
function claimWrites(): Array<{ id: string; claimRunId: unknown }> {
  return db.resultUpdateMany.mock.calls
    .map((c) => c[0] as { where: { id: string }; data: Record<string, unknown> })
    .filter((arg) => "claimRunId" in arg.data)
    .map((arg) => ({ id: arg.where.id, claimRunId: arg.data.claimRunId }));
}

// Fix round 1 (ruling R8a), now enforced by the atomic claim (2026-11-01 scale
// audit, jobs H6): a retry step claims its PostJobResult when it starts and
// only publishes while the result is still `pending` and unclaimed. If an
// overlapping run already finalized it (or an onFailure handler failed it so
// the user could retry again), publishing would post twice.
describe("retryPlatforms — a retry step only publishes a still-pending result", () => {
  function retryRun(platforms: Platform[]) {
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step: fakeStep(),
    }) as Promise<{ results: Array<{ platform: Platform; status: string }> }>;
  }

  beforeEach(() => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null });
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-x", platform: "x" },
      { id: "conn-youtube", platform: "youtube" },
    ]);
    stubResults(["x", "youtube"]);
  });

  it.each(["failed", "success"] as const)(
    "skips (no platform call, no result write) a result that is already %s",
    async (status) => {
      loseClaimFor("result-x", { status, claimRunId: null });

      const out = await retryRun(["x", "youtube"]);

      expect(db.resultUpdateMany).toHaveBeenCalledWith({
        where: { id: "result-x", status: "pending", claimRunId: null },
        data: CLAIM_DATA("run-1"),
      });
      expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["youtube"]);
      expect(db.resultUpdate.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id)).toEqual([
        "result-youtube",
      ]);
      expect(out.results).toEqual([
        { platform: "x", status: "skipped" },
        { platform: "youtube", status: "success" },
      ]);
    },
  );

  it("skips a result that no longer exists", async () => {
    loseClaimFor("result-x", null);

    const out = await retryRun(["x"]);

    expect(publishCtxs).toHaveLength(0);
    expect(db.resultUpdate).not.toHaveBeenCalled();
    expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
  });

  it("does not even write the no-connection failure over a result another run finalized", async () => {
    db.connectionFindMany.mockResolvedValue([]);
    loseClaimFor("result-x", { status: "success", claimRunId: "run-2" });

    await retryRun(["x"]);

    expect(db.resultUpdate).not.toHaveBeenCalled();
  });
});

// Final review M2: the publish-to-<platform> steps never re-checked their
// result. If `inngest.send` threw after Inngest had actually accepted the
// event (e.g. a response timeout), the route already failed the results
// (DISPATCH_FAILED) and answered 503 — yet the run still published, overwrote
// `failed` with `success`, and a user who pressed Retry (or re-posted) got a
// second post. Each step now claims its result like the R8a retry steps.
describe("publishToAllPlatforms — a publish step only publishes a still-pending result (M2)", () => {
  function publishRun(platforms: Platform[]) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step: fakeStep(),
    }) as Promise<{ status: string; results: Array<{ platform: Platform; status: string }> }>;
  }

  beforeEach(() => {
    stubResults(["x", "youtube"]);
  });

  it.each(["failed", "success"] as const)(
    "skips (no platform call, no result write) a result that is already %s",
    async (status) => {
      loseClaimFor("result-x", { status, claimRunId: null });

      const out = await publishRun(["x", "youtube"]);

      expect(db.resultUpdateMany).toHaveBeenCalledWith({
        where: { id: "result-x", status: "pending", claimRunId: null },
        data: CLAIM_DATA("run-1"),
      });
      expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["youtube"]);
      expect(db.resultUpdate.mock.calls.map((c) => (c[0] as { where: { id: string } }).where.id)).toEqual([
        "result-youtube",
      ]);
      expect(out.results).toEqual([
        { platform: "x", status: "skipped" },
        { platform: "youtube", status: "success" },
      ]);
    },
  );

  it("skips a result that no longer exists", async () => {
    stubResults(["x"]);
    loseClaimFor("result-x", null);

    const out = await publishRun(["x"]);

    expect(publishCtxs).toHaveLength(0);
    expect(db.resultUpdate).not.toHaveBeenCalled();
    expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
  });

  it("publishes a result that is still pending", async () => {
    stubResults(["x"]);
    const out = await publishRun(["x"]);

    expect(claimWrites()).toEqual([{ id: "result-x", claimRunId: "run-1" }]);
    expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["x"]);
    expect(db.resultUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "result-x", claimRunId: "run-1", status: { in: ["pending", "failed"] } },
      }),
    );
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "success", externalPostId: "ext-x", ...HEARTBEAT }),
    ]);
    expect(out.results).toEqual([{ platform: "x", status: "success" }]);
  });

  it("finalize still recomputes the job from the DB when every step skipped (the route already failed them)", async () => {
    stubResults(["x", "youtube"], "failed");
    db.resultUpdateMany.mockResolvedValue({ count: 0 });
    db.resultFindUnique.mockResolvedValue({ status: "failed", claimRunId: null });

    const out = await publishRun(["x", "youtube"]);

    expect(publishCtxs).toHaveLength(0);
    expect(db.resultUpdate).not.toHaveBeenCalled();
    expect(db.postJobUpdate).toHaveBeenCalledWith({ where: { id: "job-1" }, data: { status: "failed" } });
    expect(out.status).toBe("failed");
  });
});

type StoredResult = {
  status: string;
  claimRunId: string | null;
  socialConnectionId: string | null;
  deferredUntil?: Date | null;
  errorCode?: string | null;
};

function p2025() {
  return new Prisma.PrismaClientKnownRequestError("Record to update not found.", {
    code: "P2025",
    clientVersion: "test",
  });
}

/**
 * An in-memory PostJobResult table behind the mocked prisma calls: the claim
 * write matches only a `pending` unclaimed row, a lost claim reads back the
 * row's real state, and a finalize write matches only the claim holder.
 */
function stubResultStore(seed: Record<string, Partial<StoredResult>>) {
  const rows = new Map<string, StoredResult>(
    Object.entries(seed).map(([id, row]) => [
      id,
      { status: "pending", claimRunId: null, socialConnectionId: null, ...row },
    ]),
  );
  db.resultUpdateMany.mockImplementation(
    async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = rows.get(where.id);
      if (!row || !("claimRunId" in data)) return { count: 0 };
      if (row.status !== "pending" || row.claimRunId !== null) return { count: 0 };
      // The claim also clears a deferral (resultClaim.ts), so apply all of it.
      Object.assign(row, data);
      return { count: 1 };
    },
  );
  db.resultFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) => {
    const row = rows.get(where.id);
    return row ? { ...row } : null;
  });
  db.resultUpdate.mockImplementation(
    async ({
      where,
      data,
    }: {
      where: { id: string; claimRunId: string; status: string | { in: string[] } };
      data: Record<string, unknown>;
    }) => {
      const row = rows.get(where.id);
      const allowed = typeof where.status === "string" ? [where.status] : where.status.in;
      if (!row || row.claimRunId !== where.claimRunId || !allowed.includes(row.status)) {
        throw p2025();
      }
      // Applies a finalize (status, ...) and a deferral release (claim cleared,
      // deferredUntil set) alike; the nested job heartbeat is not a column.
      Object.assign(row, { ...data, postJob: undefined });
      return {};
    },
  );
  return rows;
}

// 2026-11-01 scale audit (jobs H6): every platform step CLAIMS its result row
// with one conditional write before it calls the platform. Two runs of one job
// - a duplicate event, a late original overlapping a retry - can therefore
// never both call the same platform, and a retried step (Task 2 raises the
// publish functions to retries: 3) finds its own claim and reports the post as
// unconfirmed instead of posting again.
describe("platform steps claim their result before calling the platform (jobs H6)", () => {
  type StepOut = { results: Array<{ platform: Platform; status: string; error?: string }> };

  function publishAs(runId: string) {
    return handlerOf(publishToAllPlatforms)({
      runId,
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step: fakeStep(),
    }) as Promise<StepOut>;
  }

  function retryAs(runId: string) {
    return handlerOf(retryPlatforms)({
      runId,
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
      step: fakeStep(),
    }) as Promise<StepOut>;
  }

  /** Hold the platform call open until `release()` so a second run can arrive mid-call. */
  function gatePlatformCall() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    getPlatformClientMock.mockImplementation(() => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        publishCtxs.push(ctx);
        await gate;
        return { externalPostId: "ext-x" };
      }),
    }));
    return release;
  }

  beforeEach(() => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
  });

  it("two runs of the same job call the platform once - the second skips while the first is mid-call", async () => {
    stubResultStore({ "result-x": {} });
    const release = gatePlatformCall();

    const first = publishAs("run-1");
    await vi.waitFor(() => expect(publishCtxs).toHaveLength(1));
    const second = await publishAs("run-2");
    release();
    const firstOut = await first;

    expect(publishCtxs).toHaveLength(1);
    expect(claimWrites()).toEqual([
      { id: "result-x", claimRunId: "run-1" },
      { id: "result-x", claimRunId: "run-2" },
    ]);
    expect(second.results).toEqual([{ platform: "x", status: "skipped" }]);
    expect(firstOut.results).toEqual([{ platform: "x", status: "success" }]);
    // The skipping run never wrote the result.
    expect(db.resultUpdate).toHaveBeenCalledTimes(1);
    expect(db.resultUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "result-x", claimRunId: "run-1" }),
      }),
    );
  });

  it("two runs racing from the start still call the platform once", async () => {
    stubResultStore({ "result-x": {} });

    const outs = await Promise.all([publishAs("run-1"), publishAs("run-2")]);

    expect(publishCtxs).toHaveLength(1);
    expect(outs.map((o) => o.results[0].status).sort()).toEqual(["skipped", "success"]);
  });

  it.each([
    ["a retry run claims the result before the original run reaches its step", retryAs, publishAs],
    ["the original run claims the result before the retry run reaches its step", publishAs, retryAs],
  ])("%s: the first claimant publishes and the other skips", async (_label, firstRun, otherRun) => {
    stubResultStore({ "result-x": {} });
    const release = gatePlatformCall();

    const first = firstRun("run-first");
    await vi.waitFor(() => expect(publishCtxs).toHaveLength(1));
    const other = await otherRun("run-other");
    release();
    const firstOut = await first;

    expect(publishCtxs).toHaveLength(1);
    expect(other.results).toEqual([{ platform: "x", status: "skipped" }]);
    expect(firstOut.results).toEqual([{ platform: "x", status: "success" }]);
  });

  it("a step that finds its OWN claim (a dead earlier attempt) does not call the platform and records PUBLISH_UNCONFIRMED", async () => {
    stubResultStore({ "result-x": { claimRunId: "run-1" } });

    const out = await publishAs("run-1");

    expect(publishCtxs).toHaveLength(0);
    expect(db.resultUpdate).toHaveBeenCalledTimes(1);
    expect(db.resultUpdate).toHaveBeenCalledWith({
      where: { id: "result-x", claimRunId: "run-1", status: "pending" },
      data: {
        status: "failed",
        errorCode: "PUBLISH_UNCONFIRMED",
        errorMessage:
          "We couldn't confirm this post. It may already be live — check the platform before you retry.",
        ...CLEARS_STATE,
        ...HEARTBEAT,
      },
    });
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Publish unconfirmed" }]);
  });

  it("does the same on the retry path", async () => {
    stubResultStore({ "result-x": { claimRunId: "run-1" } });

    const out = await retryAs("run-1");

    expect(publishCtxs).toHaveLength(0);
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "failed", errorCode: "PUBLISH_UNCONFIRMED", ...HEARTBEAT }),
    ]);
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Publish unconfirmed" }]);
  });

  it("does not throw when the claim is gone by the time the result is written (the post was already made)", async () => {
    stubResultStore({ "result-x": {} });
    db.resultUpdate.mockRejectedValue(p2025());

    const out = await publishAs("run-1");

    expect(publishCtxs).toHaveLength(1);
    expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    // Final review F6: the post is live but the row does not say so, so this is an
    // ERROR that carries the provider's post id (the only trace to reconcile by).
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("no longer holds its claim"),
      expect.objectContaining({ externalPostId: "ext-x", resultId: "result-x", runId: "run-1" }),
    );
  });

  // Fix round 1 (review Critical 2): the success write used to sit inside the
  // same try as the platform call. A DB error on that write (a pool timeout, a
  // dropped connection) fell into the catch, which recorded the LIVE post as a
  // retryable failure carrying the raw Prisma error - and a retry posts twice.
  // Now it propagates: the run fails, onFailure marks the claimed row
  // PUBLISH_UNCONFIRMED (and after Task 2 the step's retry finds its own claim
  // and does the same).
  it.each([
    ["publish step", publishAs],
    ["retry step", retryAs],
  ])("%s: a failing success write propagates and is never recorded as a retryable failure", async (_label, run) => {
    stubResultStore({ "result-x": {} });
    const poolTimeout = Object.assign(
      new Error("Timed out fetching a new connection from the connection pool"),
      { code: "P2024" },
    );
    db.resultUpdate.mockRejectedValue(poolTimeout);

    await expect(run("run-1")).rejects.toThrow("Timed out fetching a new connection");

    expect(publishCtxs).toHaveLength(1);
    // Every result write attempted was the success (an X success tries it with
    // its usage row, then alone: resultClaim.ts); no `failed` write followed.
    expect(resultWrites().length).toBeGreaterThanOrEqual(1);
    for (const write of resultWrites()) {
      expect(write).toEqual(expect.objectContaining({ status: "success", externalPostId: "ext-x" }));
    }
  });

  it("claims before every write, including the failures that never reach the platform", async () => {
    stubResultStore({ "result-x": {} });
    getPlatformClientMock.mockImplementation(() => null);

    const out = await publishAs("run-1");

    expect(db.resultUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
      db.resultUpdate.mock.invocationCallOrder[0],
    );
    expect(resultWrites()).toEqual([
      expect.objectContaining({ status: "failed", errorCode: "CLIENT_NOT_FOUND", ...HEARTBEAT }),
    ]);
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "No client" }]);
  });
});

// Fix round 1 (review Important 1): the retry run's `fail-media-unavailable`
// step used to fail every `pending` row of its platforms with MEDIA_UNAVAILABLE,
// claimed or not - so a retry run that found the media gone overwrote a live
// claimant (the original run mid-call), whose success write then found nothing
// to update. It now goes through failPendingPostJobResults, which marks claimed
// rows PUBLISH_UNCONFIRMED and fails only the unclaimed ones with this reason.
describe("retryPlatforms — fail-media-unavailable (claim-aware)", () => {
  it.each([
    ["the media item is soft-deleted", { id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: new Date() }],
    ["the media item is gone", null],
  ])("fails the re-queued platforms through the shared helper when %s", async (_label, media) => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue(media);
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x", "youtube"]);
    failPendingMock.mockResolvedValue({ failedCount: 1, unconfirmedCount: 0, status: "failed" });
    const step = fakeStep();

    const out = await handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x", "youtube"] } },
      step,
    });

    expect(step.run).toHaveBeenCalledWith("fail-media-unavailable", expect.any(Function));
    expect(failPendingMock).toHaveBeenCalledTimes(1);
    expect(failPendingMock).toHaveBeenCalledWith(
      "job-1",
      {
        errorCode: "MEDIA_UNAVAILABLE",
        errorMessage: "The media for this post is no longer available. Recreate the post.",
      },
      { platforms: ["x", "youtube"] },
    );
    // No direct, claim-blind write of its own, and nothing is published.
    expect(db.resultUpdateMany).not.toHaveBeenCalled();
    expect(db.postJobUpdate).not.toHaveBeenCalled();
    expect(publishCtxs).toHaveLength(0);
    expect(out).toEqual({ postJobId: "job-1", error: "Media unavailable" });
  });
});

// 2026-11-01 audit, Task 5: PostJobResult.socialConnectionId is nullable
// (onDelete: SetNull) so Disconnect / Switch account keep publish history. A
// retried result whose connection was removed has a null FK; the retry step
// publishes through the workspace's CURRENT connection for that platform and
// repoints the result to it, or — with no connection — fails the result with a
// clear not-connected error instead of throwing.
describe("retryPlatforms — a result whose connection was removed (Task 5)", () => {
  function retryRun(platforms: Platform[]) {
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step: fakeStep(),
    }) as Promise<{ results: Array<{ platform: Platform; status: string; error?: string }> }>;
  }

  /** Make the repoint write fail (an FK violation); the claim write still succeeds. */
  function failRepointWrites() {
    db.resultUpdateMany.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
      "socialConnectionId" in data
        ? Promise.reject(new Error("fk violation"))
        : Promise.resolve({ count: 1 }),
    );
  }

  /** Writes that point a result at a (new) connection — not status finalizes. */
  function repointWrites() {
    return db.resultUpdateMany.mock.calls
      .map((c) => c[0] as { where: unknown; data: Record<string, unknown> })
      .filter((arg) => "socialConnectionId" in arg.data);
  }

  beforeEach(() => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null });
    stubResults(["x"]);
  });

  describe("when the workspace has reconnected the platform", () => {
    beforeEach(() => {
      db.connectionFindMany.mockResolvedValue([{ id: "conn-x-new", platform: "x" }]);
      db.connectionFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve({ ...connectionRow("x"), id: where.id }),
      );
    });

    it.each([
      ["a null connection id (the connection was deleted)", null],
      ["an id of a connection that is no longer the workspace's", "conn-x-old"],
    ])("repoints a result with %s to the current connection and publishes through it", async (_label, staleId) => {
      db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: staleId });

      const out = await retryRun(["x"]);

      expect(repointWrites()).toEqual([
        { where: { id: "result-x", status: "pending" }, data: { socialConnectionId: "conn-x-new" } },
      ]);
      expect(publishCtxs.map((c) => c.socialConnection.id)).toEqual(["conn-x-new"]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("does not rewrite a result that already points at the current connection", async () => {
      db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: "conn-x-new" });

      const out = await retryRun(["x"]);

      expect(repointWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("still publishes when the repoint write itself fails (bookkeeping only)", async () => {
      db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: null });
      failRepointWrites();

      const out = await retryRun(["x"]);

      expect(publishCtxs.map((c) => c.socialConnection.id)).toEqual(["conn-x-new"]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("reports a clean CONNECTION_GONE failure if the connection vanishes before the publish step", async () => {
      db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: null });
      failRepointWrites();
      db.connectionFindUnique.mockResolvedValue(null);

      const out = await retryRun(["x"]);

      expect(publishCtxs).toHaveLength(0);
      // R59 publishing-flow L1: the saved row says Connect.
      expect(resultWrites()).toEqual([
        expect.objectContaining({
          status: "failed",
          errorCode: "CONNECTION_GONE",
          errorMessage: "X is no longer connected. Connect it in Settings, then retry.",
          ...HEARTBEAT,
        }),
      ]);
      expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Connection gone" }]);
    });
  });

  // R59 publishing-flow L1: no connection is connected again, not reconnected.
  it("fails the result CONNECTION_GONE with the Connect sentence — without throwing — when the platform has no connection", async () => {
    db.connectionFindMany.mockResolvedValue([]);
    db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: null });

    const out = await retryRun(["x"]);

    expect(publishCtxs).toHaveLength(0);
    expect(repointWrites()).toEqual([]);
    expect(resultWrites()).toEqual([
      expect.objectContaining({
        status: "failed",
        errorCode: "CONNECTION_GONE",
        errorMessage: "X is no longer connected. Connect it in Settings, then retry.",
        ...HEARTBEAT,
      }),
    ]);
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "No connection" }]);
  });

  // R59 publishing-flow L1: the run reads every connection of its platforms,
  // so a flagged one reaches publishToPlatform's own check and is told to
  // reconnect, never that it is "no longer connected".
  it("a flagged connection: the run keeps it, and its row says reconnect, not no longer connected", async () => {
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    db.connectionFindUnique.mockResolvedValue({ ...connectionRow("x"), needsReconnect: true });
    db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: "conn-x" });

    const out = await retryRun(["x"]);

    expect(db.connectionFindMany).toHaveBeenCalledWith({
      where: { workspaceId: WORKSPACE.id, platform: { in: ["x"] } },
      select: { id: true, platform: true },
    });
    expect(publishCtxs).toHaveLength(0);
    expect(resultWrites()).toEqual([
      expect.objectContaining({
        status: "failed",
        errorCode: "RECONNECT_REQUIRED",
        errorMessage: "This platform needs to be reconnected in Settings before publishing.",
        ...HEARTBEAT,
      }),
    ]);
    expect(JSON.stringify(resultWrites())).not.toContain("no longer connected");
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Reconnect required" }]);
  });

  // R124-T: a connection whose saved token can't be opened (TOKEN_ENCRYPTION_KEY
  // changed) is read through lib/db.ts as tokens null, needing a reconnect: the
  // post fails with the ordinary reconnect sentence, the platform is never
  // called with no token, and nothing throws.
  it("a connection whose token can't be opened: the reconnect failure, no platform call, no throw", async () => {
    const prev = process.env.TOKEN_ENCRYPTION_KEY;
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
      const stored = { ...connectionRow("x"), accessToken: sealSecret("token"), refreshToken: sealSecret("secret") };
      process.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
      db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
      db.connectionFindUnique.mockResolvedValue(openTokenFields(stored));
      db.resultFindUnique.mockResolvedValue({ status: "pending", socialConnectionId: "conn-x" });

      const out = await retryRun(["x"]);

      expect(publishCtxs).toHaveLength(0);
      expect(resultWrites()).toEqual([
        expect.objectContaining({
          status: "failed",
          errorCode: "RECONNECT_REQUIRED",
          errorMessage: "This platform needs to be reconnected in Settings before publishing.",
        }),
      ]);
      expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Reconnect required" }]);
    } finally {
      errorSpy.mockRestore();
      if (prev === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
      else process.env.TOKEN_ENCRYPTION_KEY = prev;
    }
  });
});

// 2026-11-02 scale audit (correctness L1): Disconnect keeps the result rows
// (socialConnectionId -> NULL), but the publish run used to be planned from the
// workspace's CURRENT connections, so a result whose connection was removed after
// dispatch was never visited and stayed `pending` until the sweeps. The run is now
// planned from the result rows: each one publishes through its platform's current
// connection, and one with none is claimed and failed CONNECTION_GONE.
describe("publishToAllPlatforms - a result whose connection was removed after dispatch (correctness L1)", () => {
  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };
  // R59 publishing-flow L1: a removed connection is connected again, so the row says Connect.
  const GONE_MESSAGE = "LinkedIn is no longer connected. Connect it in Settings, then retry.";

  type RunOut = {
    status?: string;
    error?: string;
    results?: Array<{ platform: Platform; status: string; error?: string }>;
  };

  /**
   * A run whose `fetch-data` sees `connections` (the workspace's connections now)
   * and `results` (the job's result rows, in row order; `socialConnectionId` is what
   * each row points at). The rows live in an in-memory table (stubResultStore), so
   * the claim, the finalize writes and the status recompute all see each other.
   */
  function setUpRun(args: {
    connections: Platform[];
    results: Array<[Platform, Partial<StoredResult>]>;
  }) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(
      args.connections.map((p) => ({ id: `conn-${p}`, platform: p })),
    );
    const rows = stubResultStore(
      Object.fromEntries(args.results.map(([platform, row]) => [`result-${platform}`, row])),
    );
    db.resultFindMany.mockImplementation(({ select }: { select: Record<string, boolean> }) =>
      Promise.resolve(
        [...rows].map(([id, row]) =>
          select.platform
            ? { id, platform: id.slice("result-".length), socialConnectionId: row.socialConnectionId }
            : { status: row.status },
        ),
      ),
    );
    return rows;
  }

  function run(step = fakeStep()) {
    return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
  }

  /** The platform steps of a run, in order. */
  function platformSteps(step: FakeStep) {
    return step.order.filter((s) => s.startsWith("run:publish-to-"));
  }

  /** Writes that point a result at a (new) connection - not claims or finalizes. */
  function repointWrites() {
    return db.resultUpdateMany.mock.calls
      .map((c) => c[0] as { where: unknown; data: Record<string, unknown> })
      .filter((arg) => "socialConnectionId" in arg.data);
  }

  /** A fetch-data output as a run in flight before this change memoized it. */
  function stepReplaying(memoized: Record<string, unknown>) {
    const step = fakeStep();
    const live = step.run.getMockImplementation()!;
    step.run.mockImplementation(async (id: string, cb: () => unknown) => {
      if (!(id in memoized)) return live(id, cb);
      step.order.push(`run:${id}`);
      return memoized[id];
    });
    return step;
  }

  describe("one connection removed", () => {
    beforeEach(() => {
      setUpRun({
        connections: ["x"],
        results: [
          ["x", { socialConnectionId: "conn-x" }],
          ["linkedin", { socialConnectionId: null }],
        ],
      });
    });

    it("gives the removed platform's result its own publish step, after the connected ones", async () => {
      const step = fakeStep();

      await run(step);

      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-x",
        "run:publish-to-linkedin",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
    });

    it("claims it, makes no platform call, and finalizes it failed CONNECTION_GONE", async () => {
      const out = await run();

      expect(claimWrites()).toEqual([
        { id: "result-x", claimRunId: "run-1" },
        { id: "result-linkedin", claimRunId: "run-1" },
      ]);
      // Only X reached a platform; LinkedIn's connection was never even loaded.
      expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["x"]);
      expect(getPlatformClientMock).toHaveBeenCalledTimes(1);
      expect(db.connectionFindUnique).toHaveBeenCalledTimes(1);
      expect(resultWrites()).toEqual([
        expect.objectContaining({ status: "success", externalPostId: "ext-x", ...HEARTBEAT }),
        expect.objectContaining({
          status: "failed",
          errorCode: "CONNECTION_GONE",
          errorMessage: GONE_MESSAGE,
          ...HEARTBEAT,
        }),
      ]);
      expect(resultWrites()[1]).toMatchObject(connectionGoneFailure("linkedin"));
      expect(out.results).toEqual([
        { platform: "x", status: "success" },
        { platform: "linkedin", status: "failed", error: "Connection gone" },
      ]);
    });

    it("finalizes the job completed (X went live) and sends the outcome email once", async () => {
      const step = fakeStep();

      const out = await run(step);

      expect(recomputeSpy).toHaveBeenCalledTimes(1);
      expect(db.postJobUpdate).toHaveBeenCalledWith({ where: { id: "job-1" }, data: { status: "completed" } });
      expect(out.status).toBe("completed");
      expect(step.sendEvent).toHaveBeenCalledTimes(1);
      expect(step.sendEvent).toHaveBeenCalledWith("notify-outcome", expect.objectContaining({ id: "notify-job-1-run-1" }));
    });

    it("does not repoint it (there is no connection to point at)", async () => {
      await run();

      expect(repointWrites()).toEqual([]);
    });

    it("memoizes ids only: each result's id, platform and connection id, no tokens", async () => {
      const step = fakeStep();

      await run(step);

      expect(db.resultFindMany).toHaveBeenNthCalledWith(1, {
        where: { postJobId: "job-1" },
        select: { id: true, platform: true, socialConnectionId: true },
      });
      const fetched = step.outputs["fetch-data"] as { resultRecords: unknown; socialConnections: unknown };
      expect(fetched.socialConnections).toEqual([{ id: "conn-x", platform: "x" }]);
      expect(fetched.resultRecords).toEqual([
        { id: "result-x", platform: "x", socialConnectionId: "conn-x" },
        { id: "result-linkedin", platform: "linkedin", socialConnectionId: null },
      ]);
    });
  });

  describe("the order of the platform steps", () => {
    it("keeps today's connection order for results that have a connection", async () => {
      setUpRun({
        connections: ["linkedin", "x"],
        results: [
          ["x", { socialConnectionId: "conn-x" }],
          ["linkedin", { socialConnectionId: "conn-linkedin" }],
        ],
      });
      const step = fakeStep();

      await run(step);

      expect(platformSteps(step)).toEqual(["run:publish-to-linkedin", "run:publish-to-x"]);
    });

    it("puts results without a connection after those with one, in result order", async () => {
      setUpRun({
        connections: ["youtube"],
        results: [
          ["x", { socialConnectionId: null }],
          ["youtube", { socialConnectionId: "conn-youtube" }],
          ["linkedin", { socialConnectionId: null }],
          ["tiktok", { socialConnectionId: null }],
        ],
      });
      const step = fakeStep();

      const out = await run(step);

      expect(platformSteps(step)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-x",
        "run:publish-to-linkedin",
        "run:publish-to-tiktok",
      ]);
      expect(out.results?.map((r) => [r.platform, r.status])).toEqual([
        ["youtube", "success"],
        ["x", "failed"],
        ["linkedin", "failed"],
        ["tiktok", "failed"],
      ]);
    });

    it("replays an old-shape fetch-data output (connections and results alike, no connection ids) with today's ids", async () => {
      setUpRun({
        connections: ["x", "linkedin"],
        results: [
          ["x", { socialConnectionId: "conn-x" }],
          ["linkedin", { socialConnectionId: "conn-linkedin" }],
        ],
      });
      const step = stepReplaying({
        "fetch-data": {
          user: { id: "user-1" },
          workspace: WORKSPACE,
          mediaItem: { id: "media-1", baseCaption: "c", deletedAt: null },
          socialConnections: [
            { id: "conn-x", platform: "x" },
            { id: "conn-linkedin", platform: "linkedin" },
          ],
          resultRecords: [
            { id: "result-x", platform: "x" },
            { id: "result-linkedin", platform: "linkedin" },
          ],
        },
      });

      const out = await run(step);

      expect(db.postJobFindUnique).not.toHaveBeenCalled();
      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-x",
        "run:publish-to-linkedin",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["x", "linkedin"]);
      // The old shape cannot say what a result points at, so the step asks the
      // database - and finds nothing to repoint.
      expect(repointWrites()).toEqual([]);
      expect(out.status).toBe("completed");
    });
  });

  // R63 publishing-flow-2 L1: a connection the post does not go to has no row,
  // and that is not an error; only a platform the post targets is.
  describe("a connection with no result row", () => {
    const noRowErrors = (errorLog: { mock: { calls: unknown[][] } }) =>
      errorLog.mock.calls
        .filter((call) => call[0] === "[Inngest] No result record for platform")
        .map((call) => (call[1] as { platform: Platform }).platform);

    it("a photo post with YouTube connected logs no error", async () => {
      setUpRun({ connections: ["instagram", "youtube"], results: [["instagram", { socialConnectionId: "conn-instagram" }]] });
      db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "image/jpeg" });
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);

      await run();

      expect(noRowErrors(errorLog)).toEqual([]);
      errorLog.mockRestore();
    });

    it("a Story job logs no error for the platforms it skips", async () => {
      setUpRun({
        connections: ["instagram", "facebook_page", "x", "linkedin", "youtube", "tiktok"],
        results: [
          ["instagram", { socialConnectionId: "conn-instagram" }],
          ["facebook_page", { socialConnectionId: "conn-facebook_page" }],
        ],
      });
      db.postJobFindUnique.mockResolvedValue({
        id: "job-1",
        workspaceId: WORKSPACE.id,
        publishMetadata: { targetPlatforms: ["instagram", "facebook_page"] },
      });
      db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "image/jpeg" });
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const step = fakeStep();

      await run(step);

      expect(noRowErrors(errorLog)).toEqual([]);
      expect(platformSteps(step)).toEqual(["run:publish-to-instagram", "run:publish-to-facebook_page"]);
      errorLog.mockRestore();
    });

    it("a targeted platform with no row logs the error, as before", async () => {
      setUpRun({ connections: ["instagram", "linkedin"], results: [["instagram", { socialConnectionId: "conn-instagram" }]] });
      db.postJobFindUnique.mockResolvedValue({
        id: "job-1",
        workspaceId: WORKSPACE.id,
        publishMetadata: { targetPlatforms: ["instagram", "linkedin"] },
      });
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const step = fakeStep();

      await run(step);

      expect(noRowErrors(errorLog)).toEqual(["linkedin"]);
      expect((step.outputs["fetch-data"] as { targetPlatforms?: unknown }).targetPlatforms).toEqual(["instagram", "linkedin"]);
      errorLog.mockRestore();
    });

    it("memoizes no list when the post has none, so its output is as before", async () => {
      setUpRun({ connections: ["x"], results: [["x", { socialConnectionId: "conn-x" }]] });
      const step = fakeStep();

      await run(step);

      expect(step.outputs["fetch-data"]).not.toHaveProperty("targetPlatforms");
    });

    it("a fetch-data output memoized without the list: every connection that takes the post's kind, as now", async () => {
      setUpRun({ connections: ["x", "linkedin", "youtube"], results: [["x", { socialConnectionId: "conn-x" }]] });
      const step = stepReplaying({
        "fetch-data": {
          user: { id: "user-1" },
          workspace: WORKSPACE,
          mediaItem: null,
          mediaItems: [],
          socialConnections: [
            { id: "conn-x", platform: "x" },
            { id: "conn-linkedin", platform: "linkedin" },
            { id: "conn-youtube", platform: "youtube" },
          ],
          resultRecords: [{ id: "result-x", platform: "x", socialConnectionId: "conn-x" }],
        },
      });
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);

      await run(step);

      // A text post: LinkedIn takes text, so its missing row is an error; YouTube does not.
      expect(noRowErrors(errorLog)).toEqual(["linkedin"]);
      expect(platformSteps(step)).toEqual(["run:publish-to-x"]);
      errorLog.mockRestore();
    });
  });

  describe("every connection removed", () => {
    it.each([
      ["with result rows", [["x", { socialConnectionId: null }], ["linkedin", { socialConnectionId: null }]] as Array<[Platform, Partial<StoredResult>]>],
      ["with no result rows at all", [] as Array<[Platform, Partial<StoredResult>]>],
    ])("fails the job's pending results through failPendingPostJobResults %s", async (_label, results) => {
      setUpRun({ connections: [], results });
      const step = fakeStep();

      const out = await run(step);

      expect(step.order).toEqual(["run:fetch-data", "run:mark-failed-no-connections"]);
      expect(failPendingMock).toHaveBeenCalledTimes(1);
      // Each row's platform names its own sentence (R59 publishing-flow L1).
      expect(failPendingMock).toHaveBeenCalledWith("job-1", connectionGoneFailure);
      expect(failPendingMock.mock.calls[0][1]("linkedin")).toEqual({
        errorCode: "CONNECTION_GONE",
        errorMessage: GONE_MESSAGE,
      });
      // The status is the helper's recompute, not a bare write of `failed`.
      expect(db.postJobUpdate).not.toHaveBeenCalled();
      expect(db.resultUpdate).not.toHaveBeenCalled();
      expect(publishCtxs).toHaveLength(0);
      expect(out).toEqual({ error: "No connections" });
    });

    it("sends no outcome email, as before", async () => {
      setUpRun({ connections: [], results: [["x", { socialConnectionId: null }]] });
      const step = fakeStep();

      await run(step);

      expect(step.sendEvent).not.toHaveBeenCalled();
    });
  });

  describe("a result whose connection was replaced", () => {
    it.each([
      ["a null connection id (the old connection was deleted)", null],
      ["the id of a connection that is no longer the workspace's", "conn-x-old"],
    ])("repoints a result with %s at the current connection before publishing", async (_label, staleId) => {
      setUpRun({ connections: ["x"], results: [["x", { socialConnectionId: staleId }]] });

      const out = await run();

      expect(repointWrites()).toEqual([
        { where: { id: "result-x", status: "pending" }, data: { socialConnectionId: "conn-x" } },
      ]);
      const publishVideo = getPlatformClientMock.mock.results[0].value.publishVideo as ReturnType<typeof vi.fn>;
      expect(db.resultUpdateMany.mock.invocationCallOrder[1]).toBeLessThan(publishVideo.mock.invocationCallOrder[0]);
      expect(publishCtxs.map((c) => c.socialConnection.id)).toEqual(["conn-x"]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("does not rewrite a result that already points at the current connection", async () => {
      setUpRun({ connections: ["x"], results: [["x", { socialConnectionId: "conn-x" }]] });

      await run();

      // Nothing to look up either: the memoized fetch-data output already says so.
      expect(repointWrites()).toEqual([]);
      expect(db.resultFindUnique).not.toHaveBeenCalled();
    });

    it("does not repoint a result its claim lost (another run owns it)", async () => {
      setUpRun({
        connections: ["x"],
        results: [["x", { socialConnectionId: null, claimRunId: "run-other" }]],
      });

      const out = await run();

      expect(repointWrites()).toEqual([]);
      expect(publishCtxs).toHaveLength(0);
      expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
    });
  });

  describe("a result without a connection that is no longer claimable", () => {
    it("is skipped with nothing written when it already finished (the route failed it after a dispatch error)", async () => {
      setUpRun({
        connections: ["x"],
        results: [
          ["x", { socialConnectionId: "conn-x" }],
          ["linkedin", { socialConnectionId: null, status: "failed" }],
        ],
      });

      const out = await run();

      expect(out.results).toEqual([
        { platform: "x", status: "success" },
        { platform: "linkedin", status: "skipped" },
      ]);
      expect(resultWrites()).toHaveLength(1);
    });

    it("records PUBLISH_UNCONFIRMED, not CONNECTION_GONE, when the step meets its own earlier claim", async () => {
      // YouTube is still connected (so this is not the no-connections path) but has
      // no result row; X's connection is gone and its result is already claimed.
      setUpRun({
        connections: ["youtube"],
        results: [["x", { socialConnectionId: null, claimRunId: "run-1" }]],
      });

      const out = await run();

      expect(resultWrites()).toEqual([
        expect.objectContaining({ status: "failed", errorCode: "PUBLISH_UNCONFIRMED" }),
      ]);
      expect(out.results?.map((r) => [r.platform, r.status])).toEqual([["x", "failed"]]);
    });
  });
});

// 2026-11-01 scale audit (jobs H6 + H1 + M4): the publish functions' flow-control
// and retry options. `retries: 3` is safe because every platform step claims its
// result first (a retried platform step meets its own claim and records
// PUBLISH_UNCONFIRMED instead of calling the platform again), and the DB-only
// steps are idempotent reads / recomputes.
describe("publish functions - options (event identity, flow control, retries)", () => {
  const optsOf = (fn: unknown) => (fn as { opts: Record<string, unknown> }).opts;

  it("publishToAllPlatforms: retries 3, one run per postJobId, shared concurrency, Post-now priority", () => {
    const opts = optsOf(publishToAllPlatforms);

    expect(opts.id).toBe("publish-to-all-platforms");
    expect(opts.retries).toBe(3);
    expect(opts.idempotency).toBe("event.data.postJobId");
    expect(opts.concurrency).toEqual(publishConcurrency());
    expect(opts.priority).toEqual(PUBLISH_PRIORITY);
    // Inngest allows at most two concurrency constraints per function (V3).
    expect((opts.concurrency as unknown[]).length).toBeLessThanOrEqual(2);
    expect(opts.onFailure).toBe(failInterruptedPublishRun);
  });

  it("retryPlatforms: retries 3 and the same shared concurrency, no idempotency and no postJobId key", () => {
    const opts = optsOf(retryPlatforms);

    expect(opts.id).toBe("retry-platforms");
    expect(opts.retries).toBe(3);
    expect(opts.concurrency).toEqual(publishConcurrency());
    expect((opts.concurrency as unknown[]).length).toBeLessThanOrEqual(2);
    // A function-level key would swallow a legitimate second retry of one job;
    // the per-request event id already dedupes a re-send of the same request.
    expect(opts).not.toHaveProperty("idempotency");
    expect(JSON.stringify(opts.concurrency)).not.toContain("postJobId");
    expect(opts.onFailure).toBe(failInterruptedRetryRun);
  });

  it("publish and retry draw on the SAME env-scoped keys, so they share one budget", () => {
    const keys = (fn: unknown) =>
      (optsOf(fn).concurrency as Array<{ scope: string; key: string }>).map(({ scope, key }) => [scope, key]);

    expect(keys(publishToAllPlatforms)).toEqual(keys(retryPlatforms));
    expect(keys(publishToAllPlatforms)).toEqual([
      ["env", '"publish-ws-" + event.data.workspaceId'],
      ["env", '"publish-global"'],
    ]);
  });
});

describe("publish functions - deterministic failures are not retried", () => {
  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };

  it("fetch-data throws a NonRetriableError when the job is gone", async () => {
    db.postJobFindUnique.mockResolvedValue(null);

    const error = await handlerOf(publishToAllPlatforms)({ event: publishEvent, step: fakeStep() }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe("Missing required data");
  });

  it.each([
    ["user", () => db.userFindUnique.mockResolvedValue(null)],
    ["workspace", () => db.workspaceFindUnique.mockResolvedValue(null)],
    ["media item", () => db.mediaItemFindUnique.mockResolvedValue(null)],
  ])("fetch-data throws a NonRetriableError when the %s is gone", async (_what, remove) => {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([]);
    db.resultFindMany.mockResolvedValue([]);
    remove();

    await expect(
      handlerOf(publishToAllPlatforms)({ event: publishEvent, step: fakeStep() }),
    ).rejects.toBeInstanceOf(NonRetriableError);
  });

  it("a transient database error in fetch-data stays retryable", async () => {
    db.postJobFindUnique.mockRejectedValue(new Error("Timed out fetching a new connection from the pool"));

    const error = await handlerOf(publishToAllPlatforms)({ event: publishEvent, step: fakeStep() }).catch(
      (e: unknown) => e,
    );

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(NonRetriableError);
  });
});

describe("publish functions - finalize through the locked recompute, notify with a run-scoped id", () => {
  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };

  function publishRun(platforms: Platform[], step = fakeStep(), event: HandlerArgs["event"] = publishEvent) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({ event, step }) as Promise<{
      status: string;
      results: Array<{ platform: Platform; status: string }>;
    }>;
  }

  function retryRun(platforms: Platform[], step = fakeStep()) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step,
    }) as Promise<{ status: string }>;
  }

  it("finalize-job recomputes through recomputeAndStorePostJobStatus, under the PostJob row lock", async () => {
    const step = fakeStep();

    const out = await publishRun(["x", "youtube"], step);

    expect(step.run).toHaveBeenCalledWith("finalize-job", expect.any(Function));
    expect(recomputeSpy).toHaveBeenCalledTimes(1);
    expect(recomputeSpy).toHaveBeenCalledWith("job-1");
    // The lock is the transaction's first statement, before the status write.
    expect(db.executeRaw).toHaveBeenCalledTimes(1);
    expect(db.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.postJobUpdate.mock.invocationCallOrder[0]);
    expect(db.postJobUpdate).toHaveBeenCalledWith({ where: { id: "job-1" }, data: { status: "completed" } });
    expect(out.status).toBe("completed");
  });

  it("finalize-retry recomputes through recomputeAndStorePostJobStatus, under the PostJob row lock", async () => {
    const step = fakeStep();

    const out = await retryRun(["x", "youtube"], step);

    expect(step.run).toHaveBeenCalledWith("finalize-retry", expect.any(Function));
    expect(recomputeSpy).toHaveBeenCalledTimes(1);
    expect(recomputeSpy).toHaveBeenCalledWith("job-1");
    expect(db.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.postJobUpdate.mock.invocationCallOrder[0]);
    expect(db.postJobUpdate).toHaveBeenCalledWith({ where: { id: "job-1" }, data: { status: "completed" } });
    expect(out.status).toBe("completed");
  });

  it("a failed recompute fails the step, so Inngest retries it (it is idempotent)", async () => {
    recomputeSpy.mockRejectedValueOnce(new Error("Timed out fetching a new connection from the pool"));

    await expect(publishRun(["x"])).rejects.toThrow(/pool/);
  });

  it("notify-outcome carries a run-scoped event id (publish)", async () => {
    const step = fakeStep();

    await publishRun(["x"], step);

    expect(step.sendEvent).toHaveBeenCalledWith("notify-outcome", {
      id: "notify-job-1-run-1",
      name: "notification.requested",
      data: { userId: "user-1", postJobId: "job-1" },
    });
  });

  it("notify-outcome carries a run-scoped event id (retry)", async () => {
    const step = fakeStep();

    await retryRun(["x"], step);

    expect(step.sendEvent).toHaveBeenCalledWith("notify-outcome", {
      id: "notify-job-1-run-1",
      name: "notification.requested",
      data: { userId: "user-1", postJobId: "job-1" },
    });
  });

  it("a different run of the same job notifies under its own id (a retry is a new outcome)", async () => {
    const step = fakeStep();
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);

    await (publishToAllPlatforms as unknown as {
      fn: (args: HandlerArgs) => Promise<unknown>;
    }).fn({ event: publishEvent, step, runId: "run-2" });

    expect(step.sendEvent).toHaveBeenCalledWith(
      "notify-outcome",
      expect.objectContaining({ id: "notify-job-1-run-2" }),
    );
  });

  // Review Focus 3: events enqueued BEFORE this deploy have no `workspaceId`,
  // no `immediate` and no event id. Their runs must still publish every platform
  // exactly once: the handler takes the workspace from the job row, never from
  // the event, and nothing in it reads the new fields.
  it("an event without workspaceId, immediate or an id (the pre-deploy shape) still publishes every platform exactly once", async () => {
    const platforms: Platform[] = ["x", "youtube", "tiktok"];
    const legacyEvent = {
      name: "post/publish.requested",
      data: {
        postJobId: "job-1",
        userId: "user-1",
        mediaItemId: "media-1",
        baseCaption: "c",
        perPlatformOverrides: null,
      },
    };
    expect(legacyEvent).not.toHaveProperty("id");
    expect(legacyEvent.data).not.toHaveProperty("workspaceId");
    expect(legacyEvent.data).not.toHaveProperty("immediate");

    const out = await publishRun(platforms, fakeStep(), legacyEvent);

    expect(publishCtxs.map((c) => c.socialConnection.platform).sort()).toEqual([...platforms].sort());
    expect(out.results).toEqual(platforms.map((platform) => ({ platform, status: "success" })));
    expect(out.status).toBe("completed");
  });

  it("an old retry event (no workspaceId) still retries its platforms exactly once", async () => {
    const out = await retryRun(["x", "youtube"]);

    expect(publishCtxs.map((c) => c.socialConnection.platform).sort()).toEqual(["x", "youtube"]);
    expect(out.status).toBe("completed");
  });

  // 2026-11-10: the Google post's options ride the event like YouTube's privacy
  // and reach the Google client only.
  const GOOGLE = { postType: "update", button: { type: "BOOK", url: "https://e.com/book" } } as const;

  it("hands the event's googleMetadata to the Google client only", async () => {
    await publishRun(["google_business_profile", "x"], fakeStep(), {
      ...publishEvent,
      data: { ...publishEvent.data, googleMetadata: GOOGLE },
    });

    const byPlatform = Object.fromEntries(publishCtxs.map((c) => [c.socialConnection.platform, c]));
    expect(byPlatform.google_business_profile.googleBusinessProfileMetadata).toEqual(GOOGLE);
    expect(byPlatform.x).not.toHaveProperty("googleBusinessProfileMetadata");
  });

  it("an event without googleMetadata leaves it unset (the client applies the workspace default)", async () => {
    await publishRun(["google_business_profile"]);

    expect(publishCtxs[0]).not.toHaveProperty("googleBusinessProfileMetadata");
  });

  it("a retry keeps the post's Google options from the job's snapshot", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null,
      publishMetadata: { googleBusinessProfile: GOOGLE },
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "image/jpeg" });
    db.connectionFindMany.mockResolvedValue([{ id: "conn-google_business_profile", platform: "google_business_profile" }]);
    stubResults(["google_business_profile"]);

    await handlerOf(retryPlatforms)({
      event: {
        name: "post/retry.requested",
        data: { postJobId: "job-1", userId: "user-1", platforms: ["google_business_profile"] },
      },
      step: fakeStep(),
    });

    expect(publishCtxs).toHaveLength(1);
    expect(publishCtxs[0].googleBusinessProfileMetadata).toEqual(GOOGLE);
  });

  // R21 publishing-flow L2: nothing reads a post's location, so it is neither
  // handed to a client nor carried in a step's output, even for an old job
  // whose snapshot or event still holds one (left as stored).
  describe("no location reaches the clients or the step outputs", () => {
    function publishJob(publishMetadata: unknown, event: HandlerArgs["event"] = publishEvent) {
      db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id, publishMetadata });
      db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
      db.connectionFindMany.mockResolvedValue([{ id: "conn-youtube", platform: "youtube" }]);
      stubResults(["youtube"]);
      const step = fakeStep();
      return handlerOf(publishToAllPlatforms)({ event, step }).then(() => step);
    }

    it("an old job with a stored location and an event with one: no location anywhere", async () => {
      const step = await publishJob(
        { location: "Dania (26.05,-80.11)" },
        { ...publishEvent, data: { ...publishEvent.data, location: "Old place" } },
      );
      expect(publishCtxs[0]).not.toHaveProperty("location");
      expect(JSON.stringify(step.outputs)).not.toContain("Dania");
      expect(JSON.stringify(step.outputs)).not.toContain("Old place");
    });

    it("a job with no snapshot: no location", async () => {
      await publishJob(null);
      expect(publishCtxs[0]).not.toHaveProperty("location");
    });

    it("a retry of an old job with a stored location: no location anywhere", async () => {
      db.postJobFindUnique.mockResolvedValue({
        id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
        baseCaption: "c", perPlatformOverrides: null, publishMetadata: { location: "Pompano" },
      });
      db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
      db.connectionFindMany.mockResolvedValue([{ id: "conn-youtube", platform: "youtube" }]);
      stubResults(["youtube"]);
      const step = fakeStep();

      await handlerOf(retryPlatforms)({
        event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["youtube"] } },
        step,
      });

      expect(publishCtxs).toHaveLength(1);
      expect(publishCtxs[0]).not.toHaveProperty("location");
      expect(JSON.stringify(step.outputs)).not.toContain("Pompano");
    });
  });

  // 2026-11-10: feed or Story rides the event (and the job's snapshot, for a
  // retry) and reaches its own platform's client only.
  const STORY = { placement: "story" } as const;

  it("hands the event's Story placements to the Instagram and Facebook clients only", async () => {
    await publishRun(["instagram", "facebook_page", "x"], fakeStep(), {
      ...publishEvent,
      data: { ...publishEvent.data, instagramMetadata: STORY, facebookMetadata: STORY },
    });

    const byPlatform = Object.fromEntries(publishCtxs.map((c) => [c.socialConnection.platform, c]));
    expect(byPlatform.instagram.instagramMetadata).toEqual(STORY);
    expect(byPlatform.instagram).not.toHaveProperty("facebookMetadata");
    expect(byPlatform.facebook_page.facebookMetadata).toEqual(STORY);
    expect(byPlatform.facebook_page).not.toHaveProperty("instagramMetadata");
    expect(byPlatform.x).not.toHaveProperty("instagramMetadata");
    expect(byPlatform.x).not.toHaveProperty("facebookMetadata");
  });

  it("an event without a placement leaves both unset (feed, as before)", async () => {
    await publishRun(["instagram", "facebook_page"]);

    for (const ctx of publishCtxs) {
      expect(ctx).not.toHaveProperty("instagramMetadata");
      expect(ctx).not.toHaveProperty("facebookMetadata");
    }
  });

  it("a retry keeps a Story a Story, from the job's snapshot", async () => {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null,
      publishMetadata: { instagram: STORY, facebook: STORY },
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "image/jpeg" });
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-instagram", platform: "instagram" },
      { id: "conn-facebook_page", platform: "facebook_page" },
    ]);
    stubResults(["instagram", "facebook_page"]);

    await handlerOf(retryPlatforms)({
      event: {
        name: "post/retry.requested",
        data: { postJobId: "job-1", userId: "user-1", platforms: ["instagram", "facebook_page"] },
      },
      step: fakeStep(),
    });

    const byPlatform = Object.fromEntries(publishCtxs.map((c) => [c.socialConnection.platform, c]));
    expect(byPlatform.instagram.instagramMetadata).toEqual(STORY);
    expect(byPlatform.facebook_page.facebookMetadata).toEqual(STORY);
    expect(byPlatform.instagram).not.toHaveProperty("facebookMetadata");
  });

  // V1 (2026-11-14): the video's cover is read from the job row by the publish
  // run (immediate, scheduled and promoted posts alike) and by a retry, and
  // reaches only the clients that can set one.
  const COVER_JOB = {
    id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
    baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    coverTimeMs: 2500, coverImageUrl: "https://blob.example.com/cover.jpg",
  };
  const COVER = { timeMs: 2500, imageUrl: "https://blob.example.com/cover.jpg" };
  const ALL: Platform[] = ["youtube", "instagram", "facebook_page", "linkedin", "x", "tiktok"];

  function expectCoverOnlyWhereItApplies() {
    const byPlatform = Object.fromEntries(publishCtxs.map((c) => [c.socialConnection.platform, c]));
    for (const platform of ["youtube", "instagram", "facebook_page", "linkedin"] as const) {
      expect(byPlatform[platform].cover).toEqual(COVER);
    }
    expect(byPlatform.x).not.toHaveProperty("cover");
    expect(byPlatform.tiktok).not.toHaveProperty("cover");
  }

  it("a publish run hands the job's cover to YouTube, Instagram, Facebook and LinkedIn only", async () => {
    db.postJobFindUnique.mockResolvedValue(COVER_JOB);
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue(ALL.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(ALL);

    await handlerOf(publishToAllPlatforms)({ event: publishEvent, step: fakeStep() });

    expectCoverOnlyWhereItApplies();
  });

  it("a retry keeps the job's cover", async () => {
    db.postJobFindUnique.mockResolvedValue(COVER_JOB);
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue(ALL.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(ALL);

    await handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ALL } },
      step: fakeStep(),
    });

    expectCoverOnlyWhereItApplies();
  });

  it("a job without a cover hands none to any client", async () => {
    await publishRun(["youtube", "instagram"]);
    for (const ctx of publishCtxs) expect(ctx).not.toHaveProperty("cover");
  });

  it("a client's note is saved on its successful result; a result without one writes no note", async () => {
    getPlatformClientMock.mockImplementation((platform: Platform) => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        publishCtxs.push(ctx);
        return platform === "youtube"
          ? { externalPostId: "vid-1", note: "Cover not set: YouTube only allows custom covers on verified channels." }
          : { externalPostId: `ext-${platform}` };
      }),
    }));

    await publishRun(["youtube", "x"]);

    const writes = db.resultUpdate.mock.calls.map((c) => c[0] as { where: { id: string }; data: Record<string, unknown> });
    const youtube = writes.find((w) => w.where.id === "result-youtube" && w.data.status === "success");
    const x = writes.find((w) => w.where.id === "result-x" && w.data.status === "success");
    expect(youtube?.data.note).toBe("Cover not set: YouTube only allows custom covers on verified channels.");
    expect(x?.data).not.toHaveProperty("note");
  });
});

// 2026-11-01 scale audit (platform limits): a platform that answers with a rate
// limit or quota refusal no longer fails its result. The step hands its claim
// back, the result stays `pending` with `deferredUntil`, and the RUN sleeps
// (`step.sleepUntil` frees the concurrency slot) before trying that platform
// again; the platforms that are not limited publish first.
describe("platform rate limits - durable deferral (platform limits)", () => {
  const T = Date.parse("2026-11-02T10:00:00.000Z");
  const HOUR = 3_600_000;
  const GRACE = 300_000;

  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };

  /** The platforms' `publishVideo` behaviour, by call: anything unlisted succeeds. */
  function platformCalls(impls: Partial<Record<Platform, (call: number) => Promise<unknown> | unknown>>) {
    const calls: Partial<Record<Platform, number>> = {};
    getPlatformClientMock.mockImplementation((platform: Platform) => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        publishCtxs.push(ctx);
        const call = (calls[platform] = (calls[platform] ?? 0) + 1);
        const impl = impls[platform];
        return impl ? impl(call) : { externalPostId: `ext-${platform}` };
      }),
    }));
    return calls;
  }

  type RunOut = {
    status: string;
    results: Array<{ platform: Platform; status: string; error?: string }>;
  };

  function publishRun(platforms: Platform[], step = fakeStep()) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
  }

  function retryRun(platforms: Platform[], step = fakeStep()) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step,
    }) as Promise<RunOut>;
  }

  type RateLimitKindName = "rate_limited" | "daily_limit" | "youtube_quota";
  const limited = (platform: Platform, retryAt: number | null, kind: RateLimitKindName = "rate_limited") =>
    rateLimitedError(platform, kind, retryAt);

  const failedWrites = () => resultWrites().filter((w) => w.status === "failed");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("a rate-limited platform step", () => {
    it("is not failed: its claim is released with the platform's retryAt and the step reports it deferred", async () => {
      platformCalls({
        x: (call) => {
          if (call === 1) throw limited("x", T + 2 * HOUR);
          return { externalPostId: "ext-x" };
        },
      });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      // No failed finalize anywhere.
      expect(failedWrites()).toEqual([]);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith("result-x", "run-1", {
        until: new Date(T + 2 * HOUR),
        errorCode: "RATE_LIMITED",
      });
      // ...and the release itself is the one conditional write that records it.
      expect(db.resultUpdate.mock.calls[0][0]).toEqual({
        where: { id: "result-x", claimRunId: "run-1", status: "pending" },
        data: {
          claimRunId: null,
          claimedAt: null,
          deferredUntil: new Date(T + 2 * HOUR),
          errorCode: "RATE_LIMITED",
          errorMessage: null,
          ...HEARTBEAT,
        },
      });
      // The step's (memoized) output is the deferral: platform, status, ISO retryAt. No secrets.
      expect(step.outputs["publish-to-x"]).toEqual({
        platform: "x",
        status: "deferred",
        retryAt: new Date(T + 2 * HOUR).toISOString(),
      });
      // The run then waits for it and publishes.
      expect(step.sleepUntil).toHaveBeenCalledWith("publish-to-x-wait-rl1", new Date(T + 2 * HOUR));
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("waits out the backoff schedule when the platform gave no retryAt", async () => {
      platformCalls({
        x: (call) => {
          if (call <= 3) throw limited("x", null);
          return { externalPostId: "ext-x" };
        },
      });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(releaseSpy.mock.calls.map((c) => (c[2] as { until: Date }).until.getTime())).toEqual([
        T + 60_000,
        T + 900_000,
        T + 3_600_000,
      ]);
      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-x",
        "sleepUntil:publish-to-x-wait-rl1",
        "run:publish-to-x-rl1",
        "sleepUntil:publish-to-x-wait-rl2",
        "run:publish-to-x-rl2",
        "sleepUntil:publish-to-x-wait-rl3",
        "run:publish-to-x-rl3",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("gives up on the 4th consecutive limit (attempt 3): finalized failed RATE_LIMITED with the give-up copy", async () => {
      const calls = platformCalls({
        x: () => {
          throw limited("x", T + 2 * HOUR);
        },
      });
      stubResultStore({ "result-x": {} });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(4);
      expect(releaseSpy).toHaveBeenCalledTimes(3);
      expect(step.order.filter((entry) => entry.startsWith("sleepUntil:"))).toEqual([
        "sleepUntil:publish-to-x-wait-rl1",
        "sleepUntil:publish-to-x-wait-rl2",
        "sleepUntil:publish-to-x-wait-rl3",
      ]);
      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "RATE_LIMITED",
          errorMessage: "X kept rate-limiting this post. Retry this platform later.",
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
      expect(db.resultUpdate).toHaveBeenLastCalledWith(
        expect.objectContaining({ where: { id: "result-x", claimRunId: "run-1", status: "pending" } }),
      );
      expect(out.results).toEqual([
        { platform: "x", status: "failed", error: "X kept rate-limiting this post. Retry this platform later." },
      ]);
    });

    it("waits for a platform that asks for 25 hours (the cap is 26 h, ruling R23)", async () => {
      platformCalls({
        x: (call) => {
          if (call === 1) throw limited("x", T + 25 * HOUR);
          return { externalPostId: "ext-x" };
        },
      });

      const out = await publishRun(["x"]);

      expect(releaseSpy).toHaveBeenCalledWith("result-x", "run-1", {
        until: new Date(T + 25 * HOUR),
        errorCode: "RATE_LIMITED",
      });
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("gives up at once, finalized failed, when the platform asks to wait more than 26 hours", async () => {
      const calls = platformCalls({
        x: () => {
          throw limited("x", T + 27 * HOUR);
        },
      });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(1);
      expect(releaseSpy).not.toHaveBeenCalled();
      expect(step.sleepUntil).not.toHaveBeenCalled();
      expect(failedWrites()).toEqual([
        expect.objectContaining({
          errorCode: "RATE_LIMITED",
          errorMessage: "X kept rate-limiting this post. Retry this platform later.",
        }),
      ]);
      expect(out.results[0].status).toBe("failed");
    });

    it("clamps a retryAt that is nearly due to 30 seconds from now", async () => {
      platformCalls({
        x: (call) => {
          if (call === 1) throw limited("x", T + 5_000);
          return { externalPostId: "ext-x" };
        },
      });

      await publishRun(["x"]);

      expect(releaseSpy).toHaveBeenCalledWith("result-x", "run-1", {
        until: new Date(T + 30_000),
        errorCode: "RATE_LIMITED",
      });
    });

    it.each(["x", "tiktok", "linkedin", "instagram"] as const)(
      "defers %s the same way (TikTok's creator-info refusal is rethrown by its client as the same error)",
      async (platform) => {
        platformCalls({
          [platform]: (call: number) => {
            if (call === 1) throw limited(platform, T + HOUR);
            return { externalPostId: `ext-${platform}` };
          },
        });

        const out = await publishRun([platform]);

        expect(releaseSpy).toHaveBeenCalledWith(`result-${platform}`, "run-1", {
          until: new Date(T + HOUR),
          errorCode: "RATE_LIMITED",
        });
        expect(failedWrites()).toEqual([]);
        expect(out.results).toEqual([{ platform, status: "success" }]);
      },
    );

    it("records DAILY_LIMIT for a daily_limit refusal (Instagram's 100 posts per 24 h)", async () => {
      platformCalls({
        instagram: (call) => {
          if (call === 1) throw limited("instagram", T + 23 * HOUR, "daily_limit");
          return { externalPostId: "ext-instagram" };
        },
      });

      await publishRun(["instagram"]);

      expect(releaseSpy).toHaveBeenCalledWith("result-instagram", "run-1", {
        until: new Date(T + 23 * HOUR),
        errorCode: "DAILY_LIMIT",
      });
    });

    it("finalizes failed DAILY_LIMIT with its own give-up copy when a daily limit never lifts", async () => {
      platformCalls({
        instagram: () => {
          throw limited("instagram", T + 23 * HOUR, "daily_limit");
        },
      });

      await publishRun(["instagram"]);

      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "DAILY_LIMIT",
          errorMessage: "Instagram's daily limit is still reached. Retry this platform later.",
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
    });

    it("is skipped, with no sleep, when the claim it held is gone by the time it is released", async () => {
      platformCalls({
        x: () => {
          throw limited("x", T + HOUR);
        },
      });
      stubResultStore({ "result-x": {} });
      // Something else failed the result meanwhile (the reconciler, an onFailure handler).
      db.resultUpdate.mockRejectedValue(p2025());
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(step.sleepUntil).not.toHaveBeenCalled();
      expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
    });
  });

  describe("the YouTube upload budget", () => {
    it("is spent after the claim and before the upload, and only for YouTube", async () => {
      platformCalls({});

      await publishRun(["x", "youtube"]);

      expect(consumeSlotMock).toHaveBeenCalledTimes(1);
      // updateMany calls: x's claim, youtube's claim.
      const youtubeClaim = db.resultUpdateMany.mock.invocationCallOrder[1];
      const slot = consumeSlotMock.mock.invocationCallOrder[0];
      const youtubeUpload = publishCtxs.findIndex((c) => c.socialConnection.platform === "youtube");
      expect(youtubeUpload).toBeGreaterThanOrEqual(0);
      expect(youtubeClaim).toBeLessThan(slot);
      // youtube's success write comes after the slot was taken
      expect(slot).toBeLessThan(db.resultUpdate.mock.invocationCallOrder[1]);
    });

    it("refuses without calling the API when today's budget is spent: deferred to the reset plus the grace, as a daily limit", async () => {
      const resetAt = new Date(T + 14 * HOUR);
      consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt });
      const calls = platformCalls({});
      const step = fakeStep();

      const out = await publishRun(["youtube"], step);

      // Only the second attempt (after the sleep) uploaded.
      expect(calls.youtube).toBe(1);
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
        until: new Date(resetAt.getTime() + GRACE),
        errorCode: "DAILY_LIMIT",
      });
      expect(step.outputs["publish-to-youtube"]).toEqual({
        platform: "youtube",
        status: "deferred",
        retryAt: new Date(resetAt.getTime() + GRACE).toISOString(),
      });
      expect(failedWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
    });

    it("does not call publishVideo at all while the budget stays spent, then gives up as DAILY_LIMIT", async () => {
      consumeSlotMock.mockResolvedValue({ allowed: false, resetAt: new Date(T + 14 * HOUR) });
      const calls = platformCalls({});

      const out = await publishRun(["youtube"]);

      expect(calls.youtube).toBeUndefined();
      expect(consumeSlotMock).toHaveBeenCalledTimes(4);
      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "DAILY_LIMIT",
          errorMessage: "YouTube's daily limit is still reached. Retry this platform later.",
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
      expect(out.results[0].status).toBe("failed");
      // The refusal came from our own counter, which is already spent.
      expect(exhaustBudgetMock).not.toHaveBeenCalled();
    });

    it("gives up (rather than sleeping past the 26 h cap) when the budget resets more than 26 h away", async () => {
      consumeSlotMock.mockResolvedValue({ allowed: false, resetAt: new Date(T + 27 * HOUR) });
      platformCalls({});
      const step = fakeStep();

      await publishRun(["youtube"], step);

      expect(step.sleepUntil).not.toHaveBeenCalled();
      expect(failedWrites()).toEqual([expect.objectContaining({ errorCode: "DAILY_LIMIT" })]);
    });

    it("marks today's budget used up when YouTube itself reports quotaExceeded (once per error)", async () => {
      platformCalls({
        youtube: (call) => {
          if (call === 1) throw limited("youtube", T + 14 * HOUR + GRACE, "youtube_quota");
          return { externalPostId: "ext-youtube" };
        },
      });

      await publishRun(["youtube"]);

      expect(exhaustBudgetMock).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
        until: new Date(T + 14 * HOUR + GRACE),
        errorCode: "DAILY_LIMIT",
      });
    });

    it("does not trip the budget for a plain YouTube rate limit", async () => {
      platformCalls({
        youtube: (call) => {
          if (call === 1) throw limited("youtube", T + HOUR, "rate_limited");
          return { externalPostId: "ext-youtube" };
        },
      });

      await publishRun(["youtube"]);

      expect(exhaustBudgetMock).not.toHaveBeenCalled();
      expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
        until: new Date(T + HOUR),
        errorCode: "RATE_LIMITED",
      });
    });

    it("spends ONE slot per attempt even when withTransientRetries retries the call in-step", async () => {
      platformCalls({
        youtube: (call) => {
          if (call === 1) throw Object.assign(new Error("busy"), { status: 503 });
          return { externalPostId: "ext-youtube" };
        },
      });

      const run = publishRun(["youtube"]);
      await vi.advanceTimersByTimeAsync(2_000); // the 2 s in-step backoff
      const out = await run;

      expect(publishCtxs).toHaveLength(2);
      expect(consumeSlotMock).toHaveBeenCalledTimes(1);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
    });

    it("is not spent for a result that fails before reaching the platform (no connection)", async () => {
      platformCalls({});
      db.connectionFindUnique.mockResolvedValue(null);

      await publishRun(["youtube"]);

      expect(consumeSlotMock).not.toHaveBeenCalled();
    });

    // Ruling R23 (b): Google's quota resets at midnight Pacific, but its clock may
    // lag ours by a few minutes. A quotaExceeded in the first 5 minutes of the
    // Pacific day is that lag, not a spent budget: it must not trip the NEW day's
    // counter (which would block every workspace for a day), and the wait is only
    // until the day's own reset plus the grace.
    describe("an early-morning refusal is Google's reset lagging (ruling R23)", () => {
      /** The next Pacific midnight plus the grace, as the classifier sets a quota error's retryAt. */
      const classifierRetryAt = (nowIso: string) =>
        nextPacificMidnight(new Date(nowIso)).getTime() + GRACE;

      it("Google's 403 quotaExceeded at 00:02 PST: no exhaust call, deferred to 00:05 PST today", async () => {
        const now = "2026-11-02T08:02:00Z";
        vi.setSystemTime(Date.parse(now));
        platformCalls({
          youtube: (call) => {
            if (call === 1) throw limited("youtube", classifierRetryAt(now), "youtube_quota");
            return { externalPostId: "ext-youtube" };
          },
        });
        const step = fakeStep();

        const out = await publishRun(["youtube"], step);

        // The classifier would have said tomorrow 00:05 PST (2026-11-03T08:05Z).
        expect(classifierRetryAt(now)).toBe(Date.parse("2026-11-03T08:05:00Z"));
        expect(exhaustBudgetMock).not.toHaveBeenCalled();
        expect(releaseSpy).toHaveBeenCalledTimes(1);
        expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
          until: new Date("2026-11-02T08:05:00Z"),
          errorCode: "DAILY_LIMIT",
        });
        expect(step.sleepUntil).toHaveBeenCalledWith(
          "publish-to-youtube-wait-rl1",
          new Date("2026-11-02T08:05:00Z"),
        );
        expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
      });

      it("keeps the 30 s minimum wait when the lag window is nearly over", async () => {
        const now = "2026-11-02T08:04:50Z";
        vi.setSystemTime(Date.parse(now));
        platformCalls({
          youtube: (call) => {
            if (call === 1) throw limited("youtube", classifierRetryAt(now), "youtube_quota");
            return { externalPostId: "ext-youtube" };
          },
        });

        await publishRun(["youtube"]);

        expect(exhaustBudgetMock).not.toHaveBeenCalled();
        expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
          until: new Date("2026-11-02T08:05:20Z"), // now + 30 s, not 08:05:00
          errorCode: "DAILY_LIMIT",
        });
      });

      it("our own budget refusal at 00:02 PST is treated the same way", async () => {
        const now = "2026-11-02T08:02:00Z";
        vi.setSystemTime(Date.parse(now));
        consumeSlotMock.mockResolvedValueOnce({
          allowed: false,
          resetAt: nextPacificMidnight(new Date(now)),
        });
        platformCalls({});

        await publishRun(["youtube"]);

        expect(exhaustBudgetMock).not.toHaveBeenCalled();
        expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
          until: new Date("2026-11-02T08:05:00Z"),
          errorCode: "DAILY_LIMIT",
        });
      });

      it("from 00:05 PST on, a quotaExceeded is real: it trips the counter and waits for tomorrow's reset", async () => {
        const now = "2026-11-02T08:05:00Z";
        vi.setSystemTime(Date.parse(now));
        platformCalls({
          youtube: (call) => {
            if (call === 1) throw limited("youtube", classifierRetryAt(now), "youtube_quota");
            return { externalPostId: "ext-youtube" };
          },
        });

        await publishRun(["youtube"]);

        expect(exhaustBudgetMock).toHaveBeenCalledTimes(1);
        expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
          until: new Date("2026-11-03T08:05:00Z"),
          errorCode: "DAILY_LIMIT",
        });
      });

      it("only a youtube_quota refusal is affected: a plain rate limit and a channel upload limit keep their retryAt", async () => {
        const now = "2026-11-02T08:02:00Z";
        vi.setSystemTime(Date.parse(now));
        const rateLimitedAt = Date.parse("2026-11-02T08:10:00Z");
        const channelResetAt = classifierRetryAt(now);
        const outcomes: Array<[RateLimitKindName, number]> = [];
        for (const [kind, retryAt] of [
          ["rate_limited", rateLimitedAt],
          ["daily_limit", channelResetAt],
        ] as const) {
          releaseSpy.mockClear();
          platformCalls({
            youtube: (call) => {
              if (call === 1) throw limited("youtube", retryAt, kind);
              return { externalPostId: "ext-youtube" };
            },
          });
          await publishRun(["youtube"]);
          outcomes.push([
            kind,
            (releaseSpy.mock.calls[0][2] as { until: Date }).until.getTime(),
          ]);
        }

        expect(outcomes).toEqual([
          ["rate_limited", rateLimitedAt],
          ["daily_limit", channelResetAt],
        ]);
        expect(exhaustBudgetMock).not.toHaveBeenCalled();
      });
    });

    // Ruling R23 (a): the next reset can be 25 h 35 min away on the fall-back day;
    // a woken overnight backlog must wait for it, not fail.
    it("on the fall-back day, a refusal at 00:30 PDT waits for the next reset plus the grace and does not give up", async () => {
      vi.setSystemTime(Date.parse("2027-11-07T07:30:00Z"));
      const resetAt = nextPacificMidnight(new Date("2027-11-07T07:30:00Z"));
      expect(resetAt.toISOString()).toBe("2027-11-08T08:00:00.000Z");
      consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt });
      const calls = platformCalls({});
      const step = fakeStep();

      const out = await publishRun(["youtube"], step);

      // The wait is longer than a day, so the old 24 h cap would have failed it.
      const until = new Date("2027-11-08T08:05:00Z");
      expect(until.getTime() - Date.parse("2027-11-07T07:30:00Z")).toBeGreaterThan(24 * HOUR);
      expect(releaseSpy).toHaveBeenCalledWith("result-youtube", "run-1", {
        until,
        errorCode: "DAILY_LIMIT",
      });
      expect(step.sleepUntil).toHaveBeenCalledWith("publish-to-youtube-wait-rl1", until);
      expect(failedWrites()).toEqual([]);
      expect(exhaustBudgetMock).not.toHaveBeenCalled();
      expect(calls.youtube).toBe(1);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
    });
  });

  // Review Focus 2: a YouTube result deferred ~20 h while the job's other
  // platforms already finished.
  describe("Review Focus 2 - overnight deferral", () => {
    it("X succeeds, YouTube defers ~20 h and then succeeds: one outcome email, after finalize-job, which follows publish-to-youtube-rl1", async () => {
      const resetAt = new Date(T + 20 * HOUR);
      consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt });
      platformCalls({});
      const rows = stubResultStore({ "result-x": {}, "result-youtube": {} });
      const step = fakeStep();
      // What the youtube row looks like while the run sleeps.
      let whileSleeping: unknown;
      step.sleepUntil.mockImplementation(async (id: string) => {
        step.order.push(`sleepUntil:${id}`);
        whileSleeping = { ...rows.get("result-youtube") };
      });

      const out = await publishRun(["x", "youtube"], step);

      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-x",
        "run:publish-to-youtube",
        "sleepUntil:publish-to-youtube-wait-rl1",
        "run:publish-to-youtube-rl1",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      expect(step.sendEvent).toHaveBeenCalledTimes(1);
      // While asleep: still pending, holding no claim (so no PUBLISH_UNCONFIRMED
      // mark can apply), with the instant it waits for.
      expect(whileSleeping).toMatchObject({
        status: "pending",
        claimRunId: null,
        deferredUntil: new Date(resetAt.getTime() + GRACE),
        errorCode: "DAILY_LIMIT",
      });
      // After the wake-up the claim ended the deferral and the post went out.
      expect(rows.get("result-youtube")).toMatchObject({
        status: "success",
        claimRunId: "run-1",
        deferredUntil: null,
        errorCode: null,
      });
      expect(rows.get("result-x")).toMatchObject({ status: "success" });
      expect(out.results).toEqual([
        { platform: "x", status: "success" },
        { platform: "youtube", status: "success" },
      ]);
    });

    it("a sleeping YouTube never delays the other platforms: they all publish in the first pass", async () => {
      consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt: new Date(T + 20 * HOUR) });
      platformCalls({});
      const step = fakeStep();

      await publishRun(["youtube", "x", "linkedin"], step);

      expect(step.order.slice(1)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-x",
        "run:publish-to-linkedin",
        "sleepUntil:publish-to-youtube-wait-rl1",
        "run:publish-to-youtube-rl1",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
    });

    it("the same holds for the retry function: retry-youtube keeps its id, then -wait-rl1 and -rl1, then finalize-retry and one email", async () => {
      consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt: new Date(T + 20 * HOUR) });
      platformCalls({});
      const step = fakeStep();

      await retryRun(["x", "youtube"], step);

      expect(step.order).toEqual([
        "run:fetch-retry-data",
        "run:retry-x",
        "run:retry-youtube",
        "sleepUntil:retry-youtube-wait-rl1",
        "run:retry-youtube-rl1",
        "run:finalize-retry",
        "sendEvent:notify-outcome",
      ]);
      expect(step.sendEvent).toHaveBeenCalledTimes(1);
    });
  });

  describe("resuming after a sleep", () => {
    it("bumps the job's heartbeat BEFORE claiming again, so the sweeps cannot take a run that just woke up", async () => {
      platformCalls({
        x: (call) => {
          if (call === 1) throw limited("x", T + 20 * HOUR);
          return { externalPostId: "ext-x" };
        },
      });

      await publishRun(["x"]);

      // Not on the first attempt (the previous step's heartbeat is fresh)...
      expect(db.postJobUpdateMany).toHaveBeenCalledTimes(1);
      expect(db.postJobUpdateMany).toHaveBeenCalledWith({
        where: { id: "job-1" },
        data: { updatedAt: expect.any(Date) },
      });
      // ...only on the attempt after the sleep, and before that attempt's claim.
      const claimCalls = db.resultUpdateMany.mock.invocationCallOrder;
      expect(claimCalls).toHaveLength(2);
      expect(db.postJobUpdateMany.mock.invocationCallOrder[0]).toBeGreaterThan(claimCalls[0]);
      expect(db.postJobUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(claimCalls[1]);
    });

    it("a heartbeat failure is logged and does not stop the attempt", async () => {
      platformCalls({
        x: (call) => {
          if (call === 1) throw limited("x", T + HOUR);
          return { externalPostId: "ext-x" };
        },
      });
      db.postJobUpdateMany.mockRejectedValue(new Error("pool timeout"));

      const out = await publishRun(["x"]);

      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
      expect(console.warn).toHaveBeenCalled();
    });

    it("skips (no platform call) when the result was failed meanwhile and so is no longer claimable", async () => {
      const calls = platformCalls({
        x: () => {
          throw limited("x", T + HOUR);
        },
      });
      stubResultStore({ "result-x": {} });
      const step = fakeStep();
      // While the run sleeps the reconciler gives up on the (old) job.
      step.sleepUntil.mockImplementation(async (id: string) => {
        step.order.push(`sleepUntil:${id}`);
        db.resultUpdateMany.mockResolvedValue({ count: 0 });
        db.resultFindUnique.mockResolvedValue({ status: "failed", claimRunId: null });
      });

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(1);
      expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
    });
  });
});

// 2026-11-02 scale audit (jobs, chunked uploads): a platform step that made
// progress on a large upload but has more to do reports `continue`. It hands its
// claim back (the same write bumps the job heartbeat, no deferral is recorded)
// and the run calls it again in `<stepId>-c<n>`, optionally after a durable sleep.
// The saved upload state is the only thing that crosses the step boundary.
describe("chunked uploads - continuation steps (jobs)", () => {
  const T = Date.parse("2026-11-02T10:00:00.000Z");
  const HOUR = 3_600_000;
  const SESSION_URI = "https://upload.example/session?upload_id=capability-1";

  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };

  type RunOut = {
    status: string;
    results: Array<{ platform: Platform; status: string; error?: string }>;
  };

  /** The platforms' `publishVideo` behaviour, by call: anything unlisted succeeds. */
  function platformCalls(
    impls: Partial<Record<Platform, (call: number, ctx: PublishContext) => Promise<unknown> | unknown>>,
  ) {
    const calls: Partial<Record<Platform, number>> = {};
    getPlatformClientMock.mockImplementation((platform: Platform) => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        publishCtxs.push(ctx);
        const call = (calls[platform] = (calls[platform] ?? 0) + 1);
        const impl = impls[platform];
        return impl ? impl(call, ctx) : { externalPostId: `ext-${platform}` };
      }),
    }));
    return calls;
  }

  const CONTINUE_NOW = { continuation: { resumeAt: null } };

  /** An in-memory store with the real scoping: result, run, platform and kind. */
  function memoryUploadStates() {
    const saved = new Map<string, unknown>();
    uploadStateMocks.createStore.mockImplementation(
      (args: { resultId: string; runId: string; platform: string }) => {
        const keyOf = (kind: string) => `${args.resultId}|${args.runId}|${args.platform}|${kind}`;
        return {
          load: async (kind: string) => saved.get(keyOf(kind)) ?? null,
          save: async (kind: string, snapshot: unknown) => {
            // The real store refuses a URL in the readable data (uploadState.ts).
            if ((JSON.stringify((snapshot as { data: unknown }).data) ?? "").includes("://")) {
              throw Object.assign(new Error("The upload could not be tracked."), {
                code: "UPLOAD_STATE_PLAINTEXT_URL",
              });
            }
            saved.set(keyOf(kind), snapshot);
          },
          clear: async () => {
            for (const key of [...saved.keys()]) {
              if (key.startsWith(`${args.resultId}|${args.runId}|`)) saved.delete(key);
            }
          },
        };
      },
    );
    return saved;
  }

  function publishRun(platforms: Platform[], step = fakeStep()) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
  }

  function retryRun(platforms: Platform[], step = fakeStep()) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step,
    }) as Promise<RunOut>;
  }

  const failedWrites = () => resultWrites().filter((w) => w.status === "failed");

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("a step whose client reports a continuation", () => {
    it("releases the claim (one write that bumps the heartbeat), finalizes nothing, and reports `continue` with no sleep", async () => {
      const calls = platformCalls({
        x: (call) => (call === 1 ? CONTINUE_NOW : { externalPostId: "ext-x" }),
      });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      // The step's memoized output: platform, status, the instant it is due, no sleep.
      expect(step.outputs["publish-to-x"]).toEqual({
        platform: "x",
        status: "continue",
        resumeAt: new Date(T).toISOString(),
        sleep: false,
      });
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(1);
      expect(releaseContinuationSpy).toHaveBeenCalledWith("result-x", "run-1");
      // No rate-limit bookkeeping: the release is not a deferral.
      expect(releaseSpy).not.toHaveBeenCalled();
      // The first write is the release; the only other is the continuation's own success.
      expect(resultWrites()).toEqual([
        { claimRunId: null, claimedAt: null, ...HEARTBEAT },
        { status: "success", externalPostId: "ext-x", ...CLEARS_STATE, ...HEARTBEAT },
      ]);
      expect(db.resultUpdate.mock.calls[0][0]).toMatchObject({
        where: { id: "result-x", claimRunId: "run-1", status: "pending" },
      });
      expect(failedWrites()).toEqual([]);
      expect(step.sleepUntil).not.toHaveBeenCalled();
      expect(calls.x).toBe(2);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("runs publish-to-x-c1: it claims again and calls the client with continuation 1 and a store for the same result", async () => {
      platformCalls({ x: (call) => (call === 1 ? CONTINUE_NOW : { externalPostId: "ext-x" }) });
      const step = fakeStep();

      await publishRun(["x"], step);

      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-x",
        "run:publish-to-x-c1",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      // Two claims by the same run: the step, then its continuation.
      expect(claimWrites()).toEqual([
        { id: "result-x", claimRunId: "run-1" },
        { id: "result-x", claimRunId: "run-1" },
      ]);
      expect(publishCtxs.map((c) => c.continuation)).toEqual([0, 1]);
      // The store is always handed over, built for the SAME (result, run, platform) each step.
      expect(publishCtxs.every((c) => c.uploadState !== undefined)).toBe(true);
      expect(uploadStateMocks.createStore).toHaveBeenCalledTimes(2);
      expect(uploadStateMocks.createStore.mock.calls).toEqual([
        [{ resultId: "result-x", runId: "run-1", platform: "x" }],
        [{ resultId: "result-x", runId: "run-1", platform: "x" }],
      ]);
    });

    it("refreshes the job heartbeat before the continuation step claims, not before the first step", async () => {
      platformCalls({ x: (call) => (call === 1 ? CONTINUE_NOW : { externalPostId: "ext-x" }) });

      await publishRun(["x"]);

      expect(db.postJobUpdateMany).toHaveBeenCalledTimes(1);
      expect(db.postJobUpdateMany).toHaveBeenCalledWith({
        where: { id: "job-1" },
        data: { updatedAt: expect.any(Date) },
      });
      const [firstClaim, secondClaim] = db.resultUpdateMany.mock.invocationCallOrder;
      const heartbeat = db.postJobUpdateMany.mock.invocationCallOrder[0];
      expect(heartbeat).toBeGreaterThan(firstClaim);
      expect(heartbeat).toBeLessThan(secondClaim);
    });

    it("sleeps first (publish-to-x-wait-c1) when the client asks to be called again later", async () => {
      platformCalls({
        x: (call) => (call === 1 ? { continuation: { resumeAt: T + 60_000 } } : { externalPostId: "ext-x" }),
      });
      const step = fakeStep();

      await publishRun(["x"], step);

      expect(step.outputs["publish-to-x"]).toEqual({
        platform: "x",
        status: "continue",
        resumeAt: new Date(T + 60_000).toISOString(),
        sleep: true,
      });
      expect(step.order.slice(1, 4)).toEqual([
        "run:publish-to-x",
        "sleepUntil:publish-to-x-wait-c1",
        "run:publish-to-x-c1",
      ]);
      expect(step.sleepUntil).toHaveBeenCalledWith("publish-to-x-wait-c1", new Date(T + 60_000));
    });

    it("does not sleep for a wait too short to be worth a durable sleep, and never reports a time in the past", async () => {
      platformCalls({
        x: (call) => (call === 1 ? { continuation: { resumeAt: T - 5_000 } } : { externalPostId: "ext-x" }),
        linkedin: (call) => (call === 1 ? { continuation: { resumeAt: T + 500 } } : { externalPostId: "ext-linkedin" }),
      });
      const step = fakeStep();

      await publishRun(["x", "linkedin"], step);

      expect(step.outputs["publish-to-x"]).toMatchObject({ resumeAt: new Date(T).toISOString(), sleep: false });
      expect(step.outputs["publish-to-linkedin"]).toMatchObject({ sleep: false });
      expect(step.sleepUntil).not.toHaveBeenCalled();
    });

    it("caps the wait: a continuation is not a rate-limit deferral, so a long sleep would look like a dead run to the reconciler", async () => {
      platformCalls({
        x: (call) => (call === 1 ? { continuation: { resumeAt: T + 5 * HOUR } } : { externalPostId: "ext-x" }),
      });
      const step = fakeStep();

      await publishRun(["x"], step);

      expect(step.outputs["publish-to-x"]).toEqual({
        platform: "x",
        status: "continue",
        resumeAt: new Date(T + 15 * 60_000).toISOString(),
        sleep: true,
      });
    });

    it("is skipped, with no sleep, when the claim it held is gone by the time it is released", async () => {
      platformCalls({ x: () => ({ continuation: { resumeAt: T + 60_000 } }) });
      stubResultStore({ "result-x": {} });
      // Something else failed the result meanwhile (the reconciler, an onFailure handler).
      db.resultUpdate.mockRejectedValue(p2025());
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(releaseContinuationSpy).toHaveBeenCalledTimes(1);
      expect(step.sleepUntil).not.toHaveBeenCalled();
      expect(step.order).not.toContain("run:publish-to-x-c1");
      expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
    });

    it("works the same in the retry function, under retry-<platform> ids", async () => {
      platformCalls({
        x: (call) => (call === 1 ? { continuation: { resumeAt: T + 30_000 } } : { externalPostId: "ext-x" }),
      });
      const step = fakeStep();

      const out = await retryRun(["x"], step);

      expect(step.order.filter((entry) => /retry-x/.test(entry))).toEqual([
        "run:retry-x",
        "sleepUntil:retry-x-wait-c1",
        "run:retry-x-c1",
      ]);
      expect(publishCtxs.map((c) => c.continuation)).toEqual([0, 1]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it("interleaves platforms: x continues while youtube is still on its first step", async () => {
      platformCalls({
        x: (call) => (call === 1 ? CONTINUE_NOW : { externalPostId: "ext-x" }),
      });
      const step = fakeStep();

      const out = await publishRun(["x", "youtube"], step);

      expect(step.order.slice(1, 5)).toEqual([
        "run:publish-to-x",
        "run:publish-to-youtube",
        "run:publish-to-x-c1",
        "run:finalize-job",
      ]);
      expect(out.results).toEqual([
        { platform: "x", status: "success" },
        { platform: "youtube", status: "success" },
      ]);
    });
  });

  describe("the continuation cap (MAX_CONTINUATIONS_PER_RESULT = 40)", () => {
    it("finalizes failed UPLOAD_INCOMPLETE when the 41st continuation is asked for", async () => {
      const calls = platformCalls({ x: () => CONTINUE_NOW });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      // The first step plus -c1 ... -c40; the 41st continuation never starts.
      expect(calls.x).toBe(41);
      expect(step.order).toContain("run:publish-to-x-c40");
      expect(step.order).not.toContain("run:publish-to-x-c41");
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(40);
      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "UPLOAD_INCOMPLETE",
          errorMessage: "The upload didn't finish in time. Nothing was posted — please retry.",
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
      expect(out.results).toEqual([
        {
          platform: "x",
          status: "failed",
          error: "The upload didn't finish in time. Nothing was posted — please retry.",
        },
      ]);
    });

    it("lets a result continue 40 times and still succeed", async () => {
      const calls = platformCalls({ x: (call) => (call <= 40 ? CONTINUE_NOW : { externalPostId: "ext-x" }) });

      const out = await publishRun(["x"]);

      expect(calls.x).toBe(41);
      expect(failedWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });
  });

  // 2026-11-02 scale audit (jobs B3): a post id means the commit call went through,
  // so the post is live. Continuing then would run the platform again and post twice.
  describe("a client result carrying both a continuation and a post id", () => {
    const both = { externalPostId: "ext-x", continuation: { resumeAt: null } };

    it("is finalized as success and never continued, with an error-level log", async () => {
      const calls = platformCalls({ x: () => both });
      const errorLog = vi.spyOn(logger, "error");
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(1);
      expect(releaseContinuationSpy).not.toHaveBeenCalled();
      expect(step.order).not.toContain("run:publish-to-x-c1");
      expect(resultWrites()).toEqual([
        { status: "success", externalPostId: "ext-x", ...CLEARS_STATE, ...HEARTBEAT },
      ]);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledWith(
        expect.stringMatching(/continuation.*post id|post id.*continuation/i),
        expect.objectContaining({ platform: "x", resultRecordId: "result-x", externalPostId: "ext-x" }),
      );
    });

    it("does the same in a continuation step", async () => {
      const calls = platformCalls({ x: (call) => (call === 1 ? CONTINUE_NOW : both) });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(2);
      expect(step.order).not.toContain("run:publish-to-x-c2");
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(1);
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });

    it.each([
      ["null", null],
      ["undefined", undefined],
      ["an empty string", ""],
    ])("still continues when the post id is %s (nothing is live)", async (_label, externalPostId) => {
      const calls = platformCalls({
        x: (call) => (call === 1 ? { externalPostId, continuation: { resumeAt: null } } : { externalPostId: "ext-x" }),
      });
      const errorLog = vi.spyOn(logger, "error");

      const out = await publishRun(["x"]);

      expect(calls.x).toBe(2);
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(1);
      expect(errorLog).not.toHaveBeenCalled();
      expect(out.results).toEqual([{ platform: "x", status: "success" }]);
    });
  });

  // 2026-11-02 scale audit (jobs B3): an error message can carry a capability URL (a
  // fetch error quotes the URL it failed on). It is replaced before it reaches the
  // result row, the log or the step output.
  describe("an error message that holds a URL", () => {
    const leaky = (url: string) =>
      Object.assign(new Error(`PUT ${url} failed: socket hang up`), { code: "X_VIDEO_APPEND_FAILED" });

    it("is scrubbed from the result's errorMessage, the step output and the logs", async () => {
      platformCalls({
        x: () => {
          throw leaky(SESSION_URI);
        },
      });
      const step = fakeStep();

      const out = await publishRun(["x"], step);

      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "X_VIDEO_APPEND_FAILED",
          // F1 L7: "socket hang up" is network detail, so the user reads X's plain sentence.
          errorMessage: notReachedMessage("x"),
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
      expect(out.results).toEqual([
        { platform: "x", status: "failed", error: "PUT [url] failed: socket hang up" },
      ]);
      expect(JSON.stringify(step.outputs)).not.toContain("upload.example");
      const logged = JSON.stringify(
        [console.log, console.info, console.warn, console.error].map((fn) => vi.mocked(fn).mock.calls),
      );
      expect(logged).not.toContain("upload.example");
      expect(logged).not.toContain("capability-1");
      // The rest of the failure is still logged.
      expect(logged).toContain("X_VIDEO_APPEND_FAILED");
    });

    it("replaces every http and https URL, to the next space, and leaves other text alone", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(
            new Error("a https://u.example/a?x=1 b HTTP://u.example/b c http://u.example/c; done"),
            { code: "X_VIDEO_APPEND_FAILED" },
          );
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorMessage: "a [url] b [url] c [url] done" });
    });

    it("keeps a sentence the client wrote for the user exactly as it was", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("X needs a shorter caption. Shorten it and retry."), { code: "X_TWEET_FAILED" });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorMessage: "X needs a shorter caption. Shorten it and retry." });
    });

    // F1 L7: raw error text never reaches Activity; the log keeps it.
    it("writes X's plain sentence for an HTTP status line, and logs the raw text", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Plain failure (status 400)"), { code: "X_TWEET_FAILED" });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({
        errorCode: "X_TWEET_FAILED",
        errorMessage: "X did not accept the post. Try again; if it fails again, check the post meets X's rules.",
      });
      const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
      expect(logged).toContain("Plain failure (status 400)");
    });

    // R82-OP: a retired endpoint or API version (426, 410) is ours: the
    // customer reads that, and the operator is told with the platform and code.
    it("a 426 writes the on-our-side sentence and tells the operator; a 400 does not", async () => {
      notifyOperatorMock.mockClear();
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Plain failure (status 426)"), { code: "X_TWEET_FAILED" });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({
        errorCode: "X_TWEET_FAILED",
        errorMessage: "X isn't taking posts from Vibe Socials right now. This is on our side, not your account, and nothing was posted. Try again later.",
      });
      expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
      const [kind, , lines] = notifyOperatorMock.mock.calls[0] as unknown as [string, string, string[]];
      expect(kind).toBe("platform-api");
      expect(lines.join(" ")).toContain("X_TWEET_FAILED");
      expect(lines.join(" ")).toContain("426");
    });

    it("a 400 tells nobody", async () => {
      notifyOperatorMock.mockClear();
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Plain failure (status 400)"), { code: "X_TWEET_FAILED" });
        },
      });

      await publishRun(["x"]);

      expect(notifyOperatorMock).not.toHaveBeenCalled();
    });

    it("never stores a database error's text", async () => {
      platformCalls({
        x: () => {
          throw new Error("Can't reach database server at `db.internal.example:5432`");
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorCode: "PUBLISH_FAILED", errorMessage: notReachedMessage("x") });
      expect(JSON.stringify(failedWrites())).not.toContain("db.internal.example");
    });

    it("falls back to the plain not-reached sentence for an error with no message", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error(""), { code: "X_TWEET_FAILED" });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorMessage: notReachedMessage("x") });
    });

    // Second review, item 2: for a token refresh failure the step reads whether
    // the refresher flagged the connection, which decides "reconnect" versus
    // "try again later".
    it("reads the reconnect sentence for a refresh failure that flagged the connection", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Token refresh failed (status 400)"), { code: "X_TOKEN_REFRESH_FAILED", status: 400 });
        },
      });
      db.connectionFindUnique
        .mockImplementationOnce(() => Promise.resolve(connectionRow("x")))
        .mockImplementationOnce(() => Promise.resolve({ needsReconnect: true }));

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorMessage: "Reconnect X in Settings, then retry." });
    });

    // R96-O item 4: the row isn't flagged, so the step is Disconnect, not Reconnect.
    it("reads try later, then disconnect and connect again, for a refresh refusal that left the connection healthy (invalid_client)", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Token refresh failed (status 401)"), { code: "X_TOKEN_REFRESH_FAILED", status: 401 });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({
        errorMessage: "X didn't renew the connection. Try again later. If it keeps happening, disconnect X in Settings and connect it again.",
      });
    });

    // R100-I item 3: the refresher's OAuth code reaches the mapping, so a refusal
    // of our own app's credentials reads the app-side sentence.
    it("reads the app-side sentence for a refresh refused with invalid_client (our credentials)", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("Token refresh failed (status 401)"), {
            code: "X_TOKEN_REFRESH_FAILED",
            status: 401,
            oauthError: "invalid_client",
          });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({
        errorMessage: "X refused Vibe Socials' own sign-in, not yours. We've been told and are fixing it; there's nothing for you to do.",
      });
    });

    // Review round 2, item 3: the error's HTTP status reaches the mapping.
    it("tells the user to reconnect when X answered 401", async () => {
      platformCalls({
        x: () => {
          throw Object.assign(new Error("X tweet failed (status 401)"), { code: "X_TWEET_FAILED", status: 401 });
        },
      });

      await publishRun(["x"]);

      expect(failedWrites()[0]).toMatchObject({ errorMessage: "Reconnect X in Settings, then retry." });
    });
  });

  describe("the YouTube upload budget (one slot per upload session)", () => {
    const KIND = "youtube_resumable";

    it("is spent on publish-to-youtube, and not on its continuation or its rate-limit retry (the store holds the session)", async () => {
      memoryUploadStates();
      platformCalls({
        youtube: async (call, ctx) => {
          if (call === 1) {
            await ctx.uploadState!.save(KIND, { data: { confirmed: 5 }, secret: { sessionUri: SESSION_URI } });
            return CONTINUE_NOW;
          }
          if (call === 2) {
            expect(await ctx.uploadState!.load(KIND)).not.toBeNull();
            throw rateLimitedError("youtube", "rate_limited", T + HOUR);
          }
          return { externalPostId: "ext-youtube" };
        },
      });
      const step = fakeStep();

      const out = await publishRun(["youtube"], step);

      expect(step.order.slice(1, 5)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-youtube-c1",
        "sleepUntil:publish-to-youtube-wait-rl1",
        "run:publish-to-youtube-rl1",
      ]);
      // The continuation number of the three steps: first, -c1, and -rl1 behind it.
      expect(publishCtxs.map((c) => c.continuation)).toEqual([0, 1, 1]);
      expect(consumeSlotMock).toHaveBeenCalledTimes(1);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
    });

    it("is spent again when the store holds no session for this run (state lost, or saved by another run)", async () => {
      memoryUploadStates();
      platformCalls({ youtube: (call) => (call === 1 ? CONTINUE_NOW : { externalPostId: "ext-youtube" }) });

      await publishRun(["youtube"]);

      // The client saved nothing, so the continuation starts a new session: a new slot.
      expect(consumeSlotMock).toHaveBeenCalledTimes(2);
    });

    // A YouTube session restart leaves a tombstone: readable data with the restart count and no
    // sealed secret (youtubeClient.ts). What decides the slot is whether a sealed session is saved.
    it("is spent once for the new session behind a tombstone (state with no sealed secret), and never for a live session", async () => {
      const saved = memoryUploadStates();
      platformCalls({
        youtube: async (call, ctx) => {
          if (call === 1) {
            await ctx.uploadState!.save(KIND, { data: { confirmed: 5 }, secret: { sessionUri: SESSION_URI } });
            return CONTINUE_NOW;
          }
          if (call === 2) {
            // The session is gone: the tombstone replaces it.
            await ctx.uploadState!.save(KIND, { data: { sessionRestarts: 1 } });
            return CONTINUE_NOW;
          }
          if (call === 3) {
            // The step after the tombstone starts the new session.
            await ctx.uploadState!.save(KIND, { data: { confirmed: 0, sessionRestarts: 1 }, secret: { sessionUri: SESSION_URI } });
            return CONTINUE_NOW;
          }
          return { externalPostId: "ext-youtube" };
        },
      });

      const out = await publishRun(["youtube"]);

      // The first step (no state) and the step after the tombstone: two sessions, two slots.
      expect(consumeSlotMock).toHaveBeenCalledTimes(2);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
      for (const snapshot of saved.values()) {
        expect(JSON.stringify((snapshot as { data: unknown }).data)).not.toContain("://");
      }
    });

    it("does not look at the store, or spend a slot, for another platform", async () => {
      memoryUploadStates();
      platformCalls({});

      await publishRun(["x"]);

      expect(consumeSlotMock).not.toHaveBeenCalled();
    });
  });

  describe("claims across continuation steps", () => {
    it("a continuation step that finds its OWN claim records PUBLISH_UNCONFIRMED and never calls the platform again", async () => {
      stubResultStore({ "result-x": {} });
      const calls = platformCalls({
        x: (call) => {
          // The release of -c1 fails with a database blip: the step dies holding its
          // claim, and Inngest retries it.
          if (call === 2) db.resultUpdate.mockRejectedValueOnce(new Error("connection reset"));
          return CONTINUE_NOW;
        },
      });
      const step = fakeStep();
      const innerRun = step.run.getMockImplementation()!;
      step.run.mockImplementation(async (id: string, cb: () => unknown) => {
        try {
          return await innerRun(id, cb);
        } catch (error) {
          if (id !== "publish-to-x-c1") throw error;
          return innerRun(id, cb); // Inngest's step retry
        }
      });

      const out = await publishRun(["x"], step);

      expect(calls.x).toBe(2);
      expect(failedWrites()).toEqual([
        {
          status: "failed",
          errorCode: "PUBLISH_UNCONFIRMED",
          errorMessage:
            "We couldn't confirm this post. It may already be live — check the platform before you retry.",
          ...CLEARS_STATE,
          ...HEARTBEAT,
        },
      ]);
      expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Publish unconfirmed" }]);
    });

    it("a duplicate run that took the claim between two steps makes the continuation skip without calling the platform", async () => {
      const rows = stubResultStore({ "result-x": {} });
      const calls = platformCalls({
        x: () => {
          // A duplicate run claims the result as soon as this step releases it.
          db.resultUpdate.mockImplementationOnce(async () => {
            Object.assign(rows.get("result-x")!, { claimRunId: "run-other" });
            return {};
          });
          return CONTINUE_NOW;
        },
      });

      const out = await publishRun(["x"]);

      expect(calls.x).toBe(1);
      expect(out.results).toEqual([{ platform: "x", status: "skipped" }]);
    });
  });

  describe("capability URLs", () => {
    it("never reach a step output or a log line, across a continuation and a rate-limit deferral", async () => {
      memoryUploadStates();
      platformCalls({
        youtube: async (call, ctx) => {
          await ctx.uploadState!.save("youtube_resumable", {
            data: { confirmed: call },
            secret: { sessionUri: SESSION_URI },
          });
          if (call === 1) return { continuation: { resumeAt: T + 60_000 } };
          if (call === 2) throw rateLimitedError("youtube", "rate_limited", T + HOUR);
          return { externalPostId: "ext-youtube" };
        },
      });
      const step = fakeStep();

      await publishRun(["youtube"], step);

      expect(Object.keys(step.outputs)).toEqual(
        expect.arrayContaining(["publish-to-youtube", "publish-to-youtube-c1", "publish-to-youtube-rl1"]),
      );
      const outputs = JSON.stringify(step.outputs);
      expect(outputs).not.toContain("https://");
      expect(outputs).not.toContain("capability");
      const logged = JSON.stringify(
        [console.log, console.info, console.warn, console.error].map((fn) => vi.mocked(fn).mock.calls),
      );
      expect(logged).not.toContain(SESSION_URI);
    });
  });

  // 2026-11-02 scale audit (jobs L5): the REAL Instagram client, driven by a faked
  // Graph API, polls its REELS container once a minute across steps: one step
  // creates it, then one step per status check, each after a durable sleep. Only
  // the step that sees FINISHED calls media_publish.
  describe("Instagram container polling across steps (jobs L5)", () => {
    const PAGE_TOKEN = "page-token-for-instagram-e2e";
    const containerOk = (n: number) => new Response(JSON.stringify({ id: `container-${n}` }), { status: 200 });
    const dailyCap = () =>
      new Response(
        JSON.stringify({ error: { message: "m", type: "OAuthException", code: 9, error_subcode: 2207042 } }),
        { status: 400 },
      );
    const statusOf = (code: string) => new Response(JSON.stringify({ status_code: code }), { status: 200 });
    const throttled = () =>
      new Response(JSON.stringify({ error: { message: "m", type: "OAuthException", code: 80002 } }), { status: 400 });

    /**
     * The Graph API: containers are numbered in creation order; the status answers are
     * given in order, the last one repeating; media_publish succeeds unless `publishes` says otherwise.
     */
    function stubGraph(statuses: Array<() => Response>, publishes: Array<() => Response> = []) {
      let checks = 0;
      const calls = { container: 0, status: 0, publish: 0 };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          if (url.includes("/media_publish")) {
            calls.publish += 1;
            return publishes[calls.publish - 1]?.() ?? new Response(JSON.stringify({ id: "media-1" }), { status: 200 });
          }
          if (url.includes("/ig-account-1/media")) {
            calls.container += 1;
            return containerOk(calls.container);
          }
          if (url.includes("fields=status_code")) {
            calls.status += 1;
            return statuses[Math.min(checks++, statuses.length - 1)]();
          }
          throw new Error(`Unexpected fetch in test: ${url}`);
        }),
      );
      return calls;
    }

    function instagramRun(step = fakeStep()) {
      db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
      db.mediaItemFindUnique.mockResolvedValue({
        id: "media-1",
        baseCaption: "c",
        deletedAt: null,
        mimeType: "video/mp4",
        storageLocation: "https://blob.example.com/m.mp4",
      });
      db.connectionFindMany.mockResolvedValue([{ id: "conn-instagram", platform: "instagram" }]);
      db.connectionFindUnique.mockResolvedValue({
        ...connectionRow("instagram"),
        accessToken: PAGE_TOKEN,
        accountIdentifier: "ig-account-1",
      });
      stubResults(["instagram"]);
      return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
    }

    beforeEach(() => {
      memoryUploadStates();
      getPlatformClientMock.mockImplementation(() => instagramClient);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("IN_PROGRESS, IN_PROGRESS, FINISHED: create, wait, check, wait, check, wait, check and publish", async () => {
      const graph = stubGraph([() => statusOf("IN_PROGRESS"), () => statusOf("IN_PROGRESS"), () => statusOf("FINISHED")]);
      const step = fakeStep();

      const out = await instagramRun(step);

      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-instagram",
        "sleepUntil:publish-to-instagram-wait-c1",
        "run:publish-to-instagram-c1",
        "sleepUntil:publish-to-instagram-wait-c2",
        "run:publish-to-instagram-c2",
        "sleepUntil:publish-to-instagram-wait-c3",
        "run:publish-to-instagram-c3",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      // Each of the first three steps hands its claim back and is due a minute later.
      for (const id of ["publish-to-instagram", "publish-to-instagram-c1", "publish-to-instagram-c2"]) {
        expect(step.outputs[id]).toEqual({
          platform: "instagram",
          status: "continue",
          resumeAt: new Date(T + 60_000).toISOString(),
          sleep: true,
        });
      }
      expect(step.sleepUntil).toHaveBeenCalledWith("publish-to-instagram-wait-c1", new Date(T + 60_000));
      expect(claimWrites()).toHaveLength(4);
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(3);
      expect(releaseSpy).not.toHaveBeenCalled();
      // One container, three status checks, one media_publish.
      expect(graph).toEqual({ container: 1, status: 3, publish: 1 });
      expect(resultWrites().at(-1)).toEqual({
        status: "success",
        externalPostId: "media-1",
        ...CLEARS_STATE,
        ...HEARTBEAT,
      });
      expect(failedWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "instagram", status: "success" }]);
    });

    it("refreshes the job heartbeat at every wake, so the reconciler sees a live run", async () => {
      stubGraph([() => statusOf("IN_PROGRESS"), () => statusOf("FINISHED")]);

      await instagramRun();

      // -c1 and -c2 each refresh it before claiming; the first step does not.
      expect(db.postJobUpdateMany).toHaveBeenCalledTimes(2);
    });

    it("keeps the access token out of every step output and the saved state", async () => {
      const saved = memoryUploadStates();
      stubGraph([() => statusOf("IN_PROGRESS"), () => statusOf("FINISHED")]);
      const step = fakeStep();

      await instagramRun(step);

      expect(saved.size).toBe(1);
      expect(JSON.stringify(step.outputs)).not.toContain(PAGE_TOKEN);
      expect(JSON.stringify([...saved.values()])).not.toContain(PAGE_TOKEN);
    });

    it("a container stuck IN_PROGRESS fails INSTAGRAM_VIDEO_TIMEOUT on the 5th check (-c5), with no media_publish", async () => {
      const graph = stubGraph([() => statusOf("IN_PROGRESS")]);
      const step = fakeStep();

      const out = await instagramRun(step);

      expect(step.order).toContain("run:publish-to-instagram-c5");
      expect(step.order).not.toContain("run:publish-to-instagram-c6");
      expect(graph).toEqual({ container: 1, status: 5, publish: 0 });
      expect(failedWrites()).toEqual([
        expect.objectContaining({ status: "failed", errorCode: "INSTAGRAM_VIDEO_TIMEOUT", ...CLEARS_STATE }),
      ]);
      expect(out.results).toEqual([
        {
          platform: "instagram",
          status: "failed",
          // R17 CC2: says nothing was posted and when to try again.
          error: "Instagram was still processing the video, so nothing was posted. Try again in a few minutes.",
        },
      ]);
    });

    it("a throttled status check defers on the -rl ids, keeps the state, and the next attempt checks again", async () => {
      const graph = stubGraph([() => statusOf("IN_PROGRESS"), throttled, () => statusOf("FINISHED")]);
      const step = fakeStep();

      const out = await instagramRun(step);

      expect(step.order.slice(1, 7)).toEqual([
        "run:publish-to-instagram",
        "sleepUntil:publish-to-instagram-wait-c1",
        "run:publish-to-instagram-c1",
        "sleepUntil:publish-to-instagram-wait-c2",
        "run:publish-to-instagram-c2",
        "sleepUntil:publish-to-instagram-wait-rl1",
      ]);
      expect(step.order.slice(7, 9)).toEqual(["run:publish-to-instagram-rl1", "run:finalize-job"]);
      expect(step.outputs["publish-to-instagram-c2"]).toMatchObject({ platform: "instagram", status: "deferred" });
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      // The container is never replaced, and the throttled query is the third request.
      expect(graph).toEqual({ container: 1, status: 3, publish: 1 });
      expect(out.results).toEqual([{ platform: "instagram", status: "success" }]);
    });

    // The 100-posts-a-day cap defers the result by 24 h, past Meta's 24 h container life.
    // The refusal is definitive (nothing was posted), so the saved container is dropped and
    // the deferred attempt creates a new one.
    it("after the daily cap, the deferred attempt (-rl1) creates a NEW container, waits for it, and publishes it", async () => {
      const saved = memoryUploadStates();
      const graph = stubGraph([() => statusOf("FINISHED")], [dailyCap]);
      const step = fakeStep();

      const out = await instagramRun(step);

      expect(step.order).toEqual([
        "run:fetch-data",
        "run:publish-to-instagram",
        "sleepUntil:publish-to-instagram-wait-c1",
        "run:publish-to-instagram-c1",
        "sleepUntil:publish-to-instagram-wait-rl1",
        "run:publish-to-instagram-rl1",
        "sleepUntil:publish-to-instagram-wait-c2",
        "run:publish-to-instagram-c2",
        "run:finalize-job",
        "sendEvent:notify-outcome",
      ]);
      expect(step.outputs["publish-to-instagram-c1"]).toMatchObject({ platform: "instagram", status: "deferred" });
      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(2);
      // Two containers, one status check each, two media_publish calls (the first refused).
      expect(graph).toEqual({ container: 2, status: 2, publish: 2 });
      const urls = vi.mocked(globalThis.fetch).mock.calls.map((c) => String(c[0]));
      const published = urls.filter((u) => u.includes("/media_publish"));
      expect(new URL(published[0]).searchParams.get("creation_id")).toBe("container-1");
      expect(new URL(published[1]).searchParams.get("creation_id")).toBe("container-2");
      expect(saved.size).toBe(1);
      expect(JSON.stringify([...saved.values()])).toContain("container-2");
      expect(JSON.stringify([...saved.values()])).not.toContain("container-1");
      expect(failedWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "instagram", status: "success" }]);
    });

    it("runs the other platforms while Instagram waits for its first check", async () => {
      stubGraph([() => statusOf("FINISHED")]);
      const step = fakeStep();
      db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
      db.mediaItemFindUnique.mockResolvedValue({
        id: "media-1",
        baseCaption: "c",
        deletedAt: null,
        mimeType: "video/mp4",
        storageLocation: "https://blob.example.com/m.mp4",
      });
      db.connectionFindMany.mockResolvedValue([
        { id: "conn-instagram", platform: "instagram" },
        { id: "conn-linkedin", platform: "linkedin" },
      ]);
      db.connectionFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
        Promise.resolve({
          ...connectionRow(where.id.replace("conn-", "") as Platform),
          accountIdentifier: "ig-account-1",
        }),
      );
      stubResults(["instagram", "linkedin"]);
      getPlatformClientMock.mockImplementation((platform: Platform) =>
        platform === "instagram"
          ? instagramClient
          : { publishVideo: vi.fn(async () => ({ externalPostId: "ext-linkedin" })) },
      );

      const out = (await handlerOf(publishToAllPlatforms)({ event: publishEvent, step })) as RunOut;

      expect(step.order.slice(1, 6)).toEqual([
        "run:publish-to-instagram",
        "run:publish-to-linkedin",
        "sleepUntil:publish-to-instagram-wait-c1",
        "run:publish-to-instagram-c1",
        "run:finalize-job",
      ]);
      expect(out.results).toEqual([
        { platform: "instagram", status: "success" },
        { platform: "linkedin", status: "success" },
      ]);
    });
  });

  // 2026-11-02 scale audit (jobs B3): the REAL YouTube client, driven by a faked Google
  // API, uploads a 300 MiB video across steps. Each 16 MiB chunk "takes" 50 s of the
  // fake clock, so four fit in a 225 s step (a fifth would start with 25 s left).
  describe("YouTube resumable upload across steps (jobs B3)", () => {
    const MIB = 1024 * 1024;
    const TOTAL = 300 * MIB; // 18 chunks of 16 MiB and a last one of 12 MiB
    const SESSION_SECRET = "E2E-SESSION-SECRET";
    const CHUNK_MS = 50_000;

    /**
     * Google's side: a session that remembers how many bytes it holds, a blob that serves
     * ranges of a 300 MiB video lazily, and the numbering of chunk requests (1-based, across
     * sessions). `chunkAnswer` replaces the answer to one chunk; `afterChunk` runs after it.
     */
    function stubGoogle(
      hooks: { chunkAnswer?: (n: number) => Response | undefined; afterChunk?: (n: number) => void } = {},
    ) {
      let session = 0;
      let received = 0;
      const expired = new Set<number>();
      const calls = { starts: 0, statuses: 0, chunks: 0, blobGets: 0, largestChunk: 0 };
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL, init?: RequestInit) => {
          const url = String(input);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          if (url.includes("blob.example.com")) {
            calls.blobGets += 1;
            const start = Number(/^bytes=(\d+)-$/.exec(headers.Range ?? "")?.[1] ?? 0);
            let produced = 0;
            const body = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  const size = Math.min(1_000_000, TOTAL - start - produced);
                  if (size <= 0) return controller.close();
                  controller.enqueue(new Uint8Array(size).fill(7));
                  produced += size;
                },
              },
              { highWaterMark: 0 },
            );
            return new Response(body, {
              status: 206,
              headers: { "Content-Range": `bytes ${start}-${TOTAL - 1}/${TOTAL}` },
            });
          }
          if (url.includes("uploadType=resumable&part=")) {
            calls.starts += 1;
            session += 1;
            received = 0;
            return new Response(null, {
              status: 200,
              headers: {
                Location: `https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=${SESSION_SECRET}-${session}`,
              },
            });
          }
          const id = Number(new RegExp(`${SESSION_SECRET}-(\\d+)`).exec(url)?.[1]);
          if (!id) throw new Error(`Unexpected fetch in test: ${url}`);
          if (expired.has(id)) return new Response(null, { status: 404 });

          const incomplete = () =>
            new Response(null, { status: 308, headers: received > 0 ? { Range: `bytes=0-${received - 1}` } : {} });
          if (init?.body == null) {
            calls.statuses += 1;
            return received >= TOTAL
              ? new Response(JSON.stringify({ id: "yt-300" }), { status: 201 })
              : incomplete();
          }
          calls.chunks += 1;
          const n = calls.chunks;
          vi.setSystemTime(Date.now() + CHUNK_MS);
          calls.largestChunk = Math.max(calls.largestChunk, (init.body as Buffer).length);
          const forced = hooks.chunkAnswer?.(n);
          if (forced) return forced;
          const last = Number(/^bytes \d+-(\d+)\//.exec(headers["Content-Range"] ?? "")?.[1]);
          received = Math.max(received, last + 1);
          const answer =
            received >= TOTAL ? new Response(JSON.stringify({ id: "yt-300" }), { status: 201 }) : incomplete();
          hooks.afterChunk?.(n);
          return answer;
        }),
      );
      return { calls, expireSession: () => expired.add(session) };
    }

    function youtubeRun(step = fakeStep()) {
      db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
      db.mediaItemFindUnique.mockResolvedValue({
        id: "media-1",
        baseCaption: "c",
        deletedAt: null,
        mimeType: "video/mp4",
        storageLocation: "https://blob.example.com/m.mp4",
        originalFilename: "m.mp4",
        sizeBytes: TOTAL,
        metadata: null,
      });
      db.connectionFindMany.mockResolvedValue([{ id: "conn-youtube", platform: "youtube" }]);
      stubResults(["youtube"]);
      return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
    }

    const orderOf = (step: FakeStep) => step.order.filter((entry) => /publish-to-youtube/.test(entry));

    beforeEach(() => {
      vi.stubEnv("LARGE_UPLOAD_PLATFORMS", "youtube");
      getPlatformClientMock.mockImplementation(() => youtubeClient);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    });

    it("uploads 300 MiB in five steps for ONE slot: the session is started once, every later step asks it first, the last one posts", async () => {
      const saved = memoryUploadStates();
      const google = stubGoogle();
      const step = fakeStep();

      const out = await youtubeRun(step);

      expect(orderOf(step)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-youtube-c1",
        "run:publish-to-youtube-c2",
        "run:publish-to-youtube-c3",
        "run:publish-to-youtube-c4",
      ]);
      expect(step.sleepUntil).not.toHaveBeenCalled();
      // 19 chunks (18 x 16 MiB + 12 MiB), none over 16 MiB; one session; a status query at the start of each later step.
      expect(google.calls).toMatchObject({ starts: 1, chunks: 19, statuses: 4, blobGets: 5 });
      expect(google.calls.largestChunk).toBe(16 * MIB);
      expect(consumeSlotMock).toHaveBeenCalledTimes(1);
      expect(claimWrites()).toHaveLength(5);
      expect(releaseContinuationSpy).toHaveBeenCalledTimes(4);
      expect(resultWrites().at(-1)).toEqual({
        status: "success",
        externalPostId: "yt-300",
        ...CLEARS_STATE,
        ...HEARTBEAT,
      });
      expect(failedWrites()).toEqual([]);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);

      // Only the sealed secret holds the session URI: not the readable data, a step output or a log line.
      for (const snapshot of saved.values()) {
        expect(JSON.stringify((snapshot as { data: unknown }).data)).not.toContain("://");
      }
      expect(JSON.stringify(step.outputs)).not.toContain(SESSION_SECRET);
      const logged = JSON.stringify(
        [console.log, console.info, console.warn, console.error].map((fn) => vi.mocked(fn).mock.calls),
      );
      expect(logged).not.toContain(SESSION_SECRET);
    });

    it("an expired session spends a second slot in the step that starts the new session, not in the one that finds it gone", async () => {
      memoryUploadStates();
      const google = stubGoogle({ afterChunk: (n) => (n === 4 ? google.expireSession() : undefined) });
      const step = fakeStep();

      const out = await youtubeRun(step);

      // Step 0 ends with the session expiring. -c1 learns that (404), drops the state and
      // continues without starting anything; -c2 starts the new session and spends its slot.
      expect(orderOf(step).slice(0, 4)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-youtube-c1",
        "run:publish-to-youtube-c2",
        "run:publish-to-youtube-c3",
      ]);
      expect(google.calls.starts).toBe(2);
      expect(consumeSlotMock).toHaveBeenCalledTimes(2);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
      expect(resultWrites().at(-1)).toMatchObject({ status: "success", externalPostId: "yt-300" });
    });

    it("a session lost three times fails YOUTUBE_UPLOAD_FAILED after two restarts: three sessions, three slots, nothing posted", async () => {
      const saved = memoryUploadStates();
      // Each session takes four chunks (one step), then is gone when the next step asks it.
      const google = stubGoogle({ afterChunk: (n) => (n % 4 === 0 ? google.expireSession() : undefined) });
      const step = fakeStep();

      const out = await youtubeRun(step);

      // Start, 404 (tombstone 1), start, 404 (tombstone 2), start, 404: past the cap.
      expect(orderOf(step)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-youtube-c1",
        "run:publish-to-youtube-c2",
        "run:publish-to-youtube-c3",
        "run:publish-to-youtube-c4",
        "run:publish-to-youtube-c5",
      ]);
      expect(google.calls.starts).toBe(3);
      expect(consumeSlotMock).toHaveBeenCalledTimes(3);
      expect(failedWrites()).toHaveLength(1);
      expect(failedWrites()[0]).toMatchObject({ errorCode: "YOUTUBE_UPLOAD_FAILED" });
      expect(out.results).toEqual([expect.objectContaining({ platform: "youtube", status: "failed" })]);
      // No tombstone or progress save put the session URI in the readable data.
      for (const snapshot of saved.values()) {
        expect(JSON.stringify((snapshot as { data: unknown }).data)).not.toContain("://");
      }
      expect(JSON.stringify(step.outputs)).not.toContain(SESSION_SECRET);
    });

    it("a rate limit on a chunk waits on the -rl ids and resumes the SAME session: no second slot, no second start", async () => {
      memoryUploadStates();
      const google = stubGoogle({
        chunkAnswer: (n) => (n === 6 ? new Response("", { status: 429, headers: { "Retry-After": "120" } }) : undefined),
      });
      const step = fakeStep();

      const out = await youtubeRun(step);

      expect(orderOf(step).slice(0, 4)).toEqual([
        "run:publish-to-youtube",
        "run:publish-to-youtube-c1",
        "sleepUntil:publish-to-youtube-wait-rl1",
        "run:publish-to-youtube-rl1",
      ]);
      expect(step.outputs["publish-to-youtube-c1"]).toMatchObject({ platform: "youtube", status: "deferred" });
      expect(google.calls.starts).toBe(1);
      expect(consumeSlotMock).toHaveBeenCalledTimes(1);
      expect(out.results).toEqual([{ platform: "youtube", status: "success" }]);
      expect(resultWrites().at(-1)).toMatchObject({ status: "success", externalPostId: "yt-300" });
    });
  });
});

// Review Focus 2, the sweep side. The 6 h stale sweep fails dispatched jobs whose
// heartbeat is older than 6 h; a job whose YouTube result sleeps ~20 h has such a
// heartbeat and must be left alone.
describe("stalePostJobSweep - deferral exclusion and singleton", () => {
  const NOW = Date.parse("2026-11-02T10:30:00.000Z");
  const optsOf = () => (stalePostJobSweep as unknown as { opts: Record<string, unknown> }).opts;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    db.postJobFindMany.mockResolvedValue([]);
    db.postJobUpdateMany.mockResolvedValue({ count: 0 });
    // No pending results unless a test says so: the job is ended through finishPostJob.
    db.resultFindMany.mockResolvedValue([]);
    healResultWorkspaceIdsMock.mockReset();
    healResultWorkspaceIdsMock.mockResolvedValue({ healed: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // R27 MM4: a job closed here with results still pending used to keep them
  // pending for good: the 2-hour reconciler takes only in_progress jobs, and
  // Retry only failed rows. They now go through the shared transactional rule.
  describe("a stale job with results still pending", () => {
    const STALE = new Date(NOW - 7 * 3_600_000);
    const sweep = (step = fakeStep()) =>
      handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step }).then((out) => ({ out, step }));

    beforeEach(() => {
      db.postJobFindMany.mockResolvedValue([{ id: "stale-1", userId: "user-1", updatedAt: STALE }]);
      db.resultFindMany.mockResolvedValue([{ id: "r1" }]);
      finishSpy.mockReset();
      finishSpy.mockResolvedValue(1);
    });

    it("marks them with the stalled reason (claimed ones become unconfirmed there), re-checking the job is still stale, not finishPostJob", async () => {
      failIfStaleMock.mockResolvedValue({ marked: true, failedCount: 1, unconfirmedCount: 1, status: "failed" });

      const { out, step } = await sweep();

      expect(db.resultFindMany).toHaveBeenCalledWith({
        where: { postJobId: "stale-1", status: "pending" },
        select: { id: true },
        take: 1,
      });
      const cutoff = new Date(NOW - STALE_AFTER_MS);
      expect(failIfStaleMock).toHaveBeenCalledWith("stale-1", PUBLISH_STALLED_FAILURE, {
        cutoff,
        job: { status: { in: ["pending", "in_progress"] }, updatedAt: { lt: cutoff } },
      });
      expect(failPendingMock).not.toHaveBeenCalled();
      expect(finishSpy).not.toHaveBeenCalled();
      expect(out).toMatchObject({ swept: 1 });
      expect(step.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [
        {
          id: `notify-stale-stale-1-${STALE.getTime()}`,
          name: "notification.requested",
          data: { userId: "user-1", postJobId: "stale-1" },
        },
      ]);
    });

    it("rows another sweep or the reconciler already marked: nothing changes, nothing is counted or announced", async () => {
      failIfStaleMock.mockResolvedValue({ marked: true, failedCount: 0, unconfirmedCount: 0, status: "failed" });

      const { out, step } = await sweep();

      expect(out).toMatchObject({ swept: 0 });
      expect(step.sendEvent).not.toHaveBeenCalled();
    });

    it("the job was touched after the candidate read (a run woke and claimed a row): not marked, no email", async () => {
      failIfStaleMock.mockResolvedValue({ marked: false });

      const { out, step } = await sweep();

      expect(out).toMatchObject({ swept: 0 });
      expect(step.sendEvent).not.toHaveBeenCalled();
      expect(finishSpy).not.toHaveBeenCalled();
    });
  });

  it("does not fail a job that has a pending result deferred to a platform limit", async () => {
    db.postJobFindMany.mockResolvedValue([{ id: "stale-1" }]);
    finishSpy.mockReset();
    finishSpy.mockResolvedValue(1);

    await handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step: fakeStep() });

    const cutoff = new Date(NOW - STALE_AFTER_MS);
    const stale = {
      status: { in: ["pending", "in_progress"] },
      updatedAt: { lt: cutoff },
      // Review Focus 2: a deferral still in the future, or ended less than 6 h ago.
      results: { none: { status: "pending", deferredUntil: { gte: cutoff } } },
    };
    expect(db.postJobFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: stale }));
    expect(finishSpy).toHaveBeenCalledTimes(1);
    // The write re-checks the rule, so a job that moved since the read is left alone;
    // finishPostJob stamps the media of a job it did fail.
    expect(finishSpy).toHaveBeenCalledWith(expect.anything(), {
      where: { id: "stale-1", ...stale },
      data: { status: "failed" },
      now: new Date(NOW),
    });
  });

  // Coordinator follow-up 3 (F1 H2): a job the sweep fails used its media now,
  // stamped by the same helper every other finalize path uses.
  it("ends each stale job through finishPostJob and counts only the ones it failed", async () => {
    db.postJobFindMany.mockResolvedValue([{ id: "stale-1" }, { id: "moved-on" }]);
    finishSpy.mockReset();
    finishSpy.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    const out = await handlerOf(stalePostJobSweep)({
      event: { name: "inngest/scheduled.timer", data: {} },
      step: fakeStep(),
    });

    expect(out).toMatchObject({ swept: 1 });
    expect(finishSpy.mock.calls.map(([, args]) => (args as { where: { id: string } }).where.id)).toEqual([
      "stale-1",
      "moved-on",
    ]);
  });

  // R5-client-journey L3 review: every path that finishes a job notifies once.
  describe("announcing the jobs it fails", () => {
    const STALE = new Date(NOW - 7 * 3_600_000);
    const sweep = (step = fakeStep()) =>
      handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step }).then(() => step);

    it("sends one notification.requested per job it failed, after the sweep step, ids from the stale heartbeat", async () => {
      db.postJobFindMany.mockResolvedValue([
        { id: "stale-1", userId: "user-1", updatedAt: STALE },
        { id: "moved-on", userId: "user-2", updatedAt: STALE },
      ]);
      finishSpy.mockReset();
      finishSpy.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

      const step = await sweep();

      expect(db.postJobFindMany.mock.calls[0][0].select).toEqual({ id: true, userId: true, updatedAt: true });
      expect(step.order).toEqual([
        "run:fail-stale-post-jobs",
        "sendEvent:notify-stale-closed",
        "run:heal-result-workspace",
      ]);
      expect(step.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [
        {
          id: `notify-stale-stale-1-${STALE.getTime()}`,
          name: "notification.requested",
          data: { userId: "user-1", postJobId: "stale-1" },
        },
      ]);
    });

    it("a replay sends the same ids (Inngest dedupes them), and nothing failed sends nothing", async () => {
      db.postJobFindMany.mockResolvedValue([{ id: "stale-1", userId: "user-1", updatedAt: STALE }]);
      finishSpy.mockReset();
      finishSpy.mockResolvedValue(1);
      const first = await sweep();
      const second = await sweep();
      expect((first.sendEvent.mock.calls[0] as unknown[])[1]).toEqual((second.sendEvent.mock.calls[0] as unknown[])[1]);

      finishSpy.mockReset();
      finishSpy.mockResolvedValue(0);
      expect((await sweep()).sendEvent).not.toHaveBeenCalled();
    });

    // Review 2: a sweep that began on the old code and resumes on this one
    // replays the old step output, which has no `closed`.
    it("a step output saved by the old code (no closed list) sends nothing and does not fail", async () => {
      const step = fakeStep();
      const runStep = step.run.getMockImplementation()!;
      step.run.mockImplementation(async (id: string, cb: () => unknown) =>
        id === "fail-stale-post-jobs" ? { swept: 1, cutoff: "2026-11-02T04:30:00.000Z" } : runStep(id, cb),
      );

      await expect(
        handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step }),
      ).resolves.toMatchObject({ swept: 1 });
      expect(step.sendEvent).not.toHaveBeenCalled();
    });

    // R111-J: each job is failed by its own write, committed at once, but the
    // notices went out only from the step's return. A throw on job k failed the
    // step; its retry no longer saw jobs 1..k-1 (already failed), so their owners
    // were never told.
    describe("one job's failure does not lose the others' notices", () => {
      const jobs = [1, 2, 3].map((n) => ({ id: `stale-${n}`, userId: `user-${n}`, updatedAt: STALE }));
      const eventFor = (n: number) => ({
        id: `notify-stale-stale-${n}-${STALE.getTime()}`,
        name: "notification.requested",
        data: { userId: `user-${n}`, postJobId: `stale-${n}` },
      });

      it("job 2 of 3 throws: the step completes, jobs 1 and 3 are announced, the error is logged once", async () => {
        const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          db.postJobFindMany.mockResolvedValue(jobs);
          finishSpy.mockReset();
          finishSpy.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce(1);
          const step = fakeStep();

          await expect(
            handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step }),
          ).resolves.toMatchObject({ swept: 2 });

          expect(step.sendEvent).toHaveBeenCalledTimes(1);
          expect(step.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [eventFor(1), eventFor(3)]);
          expect(errorSpy).toHaveBeenCalledTimes(1);
          expect(errorSpy.mock.calls[0][0]).toContain("[StaleSweep]");
          expect(errorSpy.mock.calls[0][1]).toMatchObject({ postJobIds: ["stale-2"] });
        } finally {
          errorSpy.mockRestore();
        }
      });

      // R111-J fix round 2: a database that drops mid-loop would make every job
      // wait out its transaction limits, and 500 of them pass Vercel's 300 s cap.
      const many = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ id: `stale-${i + 1}`, userId: `user-${i + 1}`, updatedAt: STALE }));
      /** finishPostJob fails for the listed jobs and ends the others. */
      const failFor = (broken: Set<string>) => {
        finishSpy.mockReset();
        finishSpy.mockImplementation(async (_client: unknown, args: { where: { id: string } }) => {
          if (broken.has(args.where.id)) throw new Error("db blip");
          return 1;
        });
      };
      const triedIds = () => finishSpy.mock.calls.map(([, args]) => (args as { where: { id: string } }).where.id);

      it("stops after 3 errors in a row: job 1 announced, job 5 not tried, one log says how many were left", async () => {
        const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          db.postJobFindMany.mockResolvedValue(many(5));
          failFor(new Set(["stale-2", "stale-3", "stale-4"]));

          const step = await sweep();

          expect(triedIds()).toEqual(["stale-1", "stale-2", "stale-3", "stale-4"]);
          expect(step.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [eventFor(1)]);
          expect(errorSpy).toHaveBeenCalledTimes(1);
          expect(errorSpy.mock.calls[0][0]).toContain("stopped after 3 errors in a row");
          expect(errorSpy.mock.calls[0][1]).toMatchObject({ postJobIds: ["stale-2", "stale-3", "stale-4"], left: 1 });
        } finally {
          errorSpy.mockRestore();
        }
      });

      it("a success resets the count: errors that never come 3 in a row let every other job run", async () => {
        const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          db.postJobFindMany.mockResolvedValue(many(7));
          failFor(new Set(["stale-2", "stale-3", "stale-5", "stale-6"]));

          const step = await sweep();

          expect(triedIds()).toHaveLength(7);
          expect(step.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [eventFor(1), eventFor(4), eventFor(7)]);
          expect(errorSpy).toHaveBeenCalledTimes(1);
          expect(errorSpy.mock.calls[0][0]).not.toContain("stopped");
        } finally {
          errorSpy.mockRestore();
        }
      });

      it("the next sweep (or a replayed run) announces only the job left over: no notice is sent twice", async () => {
        const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          db.postJobFindMany.mockResolvedValue(jobs);
          finishSpy.mockReset();
          finishSpy.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("db blip")).mockResolvedValueOnce(1);
          const first = await sweep();
          // Jobs 1 and 3 are failed now, so only job 2 is still stale.
          db.postJobFindMany.mockResolvedValue([jobs[1]]);
          finishSpy.mockResolvedValue(1);
          const second = await sweep();

          const ids = [first, second].flatMap((step) =>
            step.sendEvent.mock.calls.flatMap((call) => ((call as unknown[])[1] as Array<{ id: string }>).map((e) => e.id)),
          );
          expect(ids).toEqual([eventFor(1).id, eventFor(3).id, eventFor(2).id]);
          expect(errorSpy).toHaveBeenCalledTimes(1);
        } finally {
          errorSpy.mockRestore();
        }
      });
    });

    // R111-J follow-up: finishPostJob writes the status, then stamps the media.
    // Outside a transaction a stamp that threw left the job failed, untold, and
    // no longer stale for any later sweep. In one transaction the status change
    // rolls back too.
    it("a media stamp that throws rolls the status change back, so a later sweep fails and announces the job", async () => {
      const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      /** Job status writes that stand: through the transaction only when it committed, or straight to the table. */
      const saved: string[] = [];
      let stampFails = true;
      const txSpy = vi.spyOn(prisma, "$transaction").mockImplementation((async (
        callback: (tx: unknown) => unknown,
        options: unknown,
      ) => {
        expect(options).toEqual({ maxWait: RECOMPUTE_TX_MAX_WAIT_MS, timeout: RECOMPUTE_TX_TIMEOUT_MS });
        const staged: string[] = [];
        const out = await callback({ stage: (id: string) => staged.push(id) });
        saved.push(...staged);
        return out;
      }) as never);
      try {
        db.postJobFindMany.mockResolvedValue([{ id: "stale-1", userId: "user-1", updatedAt: STALE }]);
        finishSpy.mockReset();
        // finishPostJob's two writes: the status on the client it is given, then the stamp.
        finishSpy.mockImplementation(async (client: { stage?: (id: string) => void }, args: { where: { id: string } }) => {
          if (client.stage) client.stage(args.where.id);
          else saved.push(args.where.id);
          if (stampFails) throw new Error("stamp failed");
          return 1;
        });

        const first = await sweep();

        expect(saved).toEqual([]);
        expect(first.sendEvent).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledTimes(1);

        // Still stale, so the next sweep takes it again.
        stampFails = false;
        const second = await sweep();

        expect(saved).toEqual(["stale-1"]);
        expect(second.sendEvent).toHaveBeenCalledWith("notify-stale-closed", [
          {
            id: `notify-stale-stale-1-${STALE.getTime()}`,
            name: "notification.requested",
            data: { userId: "user-1", postJobId: "stale-1" },
          },
        ]);
      } finally {
        txSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it("a failed send is logged and the sweep still completes", async () => {
      const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      try {
        db.postJobFindMany.mockResolvedValue([{ id: "stale-1", userId: "user-1", updatedAt: STALE }]);
        finishSpy.mockReset();
        finishSpy.mockResolvedValue(1);
        const step = fakeStep();
        step.sendEvent.mockRejectedValueOnce(new Error("send failed"));

        await expect(
          handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step }),
        ).resolves.toMatchObject({ swept: 1 });
        expect(step.order).toContain("run:heal-result-workspace");
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  it("runs one sweep at a time (singleton skip)", () => {
    expect(optsOf().id).toBe("stale-post-job-sweep");
    expect(optsOf().singleton).toEqual({ mode: "skip" });
  });
});

// 2026-11-01 scale audit (db M5): rows the previous deployment writes while the
// workspaceId migrations run carry a NULL workspaceId; the hourly sweep heals
// them, in its own step, so a heal failure can never fail the stale-job sweep.
describe("stalePostJobSweep - result workspace heal step", () => {
  const NOW = Date.parse("2026-11-02T10:30:00.000Z");
  const run = (step = fakeStep()) =>
    handlerOf(stalePostJobSweep)({ event: { name: "inngest/scheduled.timer", data: {} }, step });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    db.postJobFindMany.mockResolvedValue([]);
    db.postJobUpdateMany.mockResolvedValue({ count: 0 });
    // No pending results: each job is ended through finishPostJob.
    db.resultFindMany.mockResolvedValue([]);
    healResultWorkspaceIdsMock.mockReset();
    healResultWorkspaceIdsMock.mockResolvedValue({ healed: 0 });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs fail-stale-post-jobs, then heal-result-workspace", async () => {
    const step = fakeStep();
    await run(step);

    expect(step.order).toEqual(["run:fail-stale-post-jobs", "run:heal-result-workspace"]);
    expect(healResultWorkspaceIdsMock).toHaveBeenCalledTimes(1);
  });

  it("returns the heal count as the step output", async () => {
    healResultWorkspaceIdsMock.mockResolvedValue({ healed: 12 });
    const step = fakeStep();
    await run(step);

    expect(step.outputs["heal-result-workspace"]).toEqual({ healed: 12 });
  });

  it("logs a heal error and still completes the sweep", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      healResultWorkspaceIdsMock.mockRejectedValue(new Error("db down"));
      db.postJobFindMany.mockResolvedValue([{ id: "a" }, { id: "b" }]);
      finishSpy.mockReset();
      finishSpy.mockResolvedValue(1);
      const step = fakeStep();

      await expect(run(step)).resolves.toMatchObject({ swept: 2 });

      expect(step.order).toEqual(["run:fail-stale-post-jobs", "sendEvent:notify-stale-closed", "run:heal-result-workspace"]);
      expect(step.outputs["heal-result-workspace"]).toEqual({ healed: 0 });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy.mock.calls[0][0]).toContain("[StaleSweep]");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("does not reach the heal when the stale-job step itself fails", async () => {
    db.postJobFindMany.mockRejectedValue(new Error("db down"));
    const step = fakeStep();

    await expect(run(step)).rejects.toThrow("db down");

    expect(healResultWorkspaceIdsMock).not.toHaveBeenCalled();
  });
});

// Fix round 1 (Important 1): `notify-outcome` used to be sent after every
// finalize. With a deferral that is wrong: a retry run that finalizes while
// another platform's result is still asleep would email "YouTube: Pending", and
// the original run would email again ~20 h later. The event is now sent only when
// the memoized finalize result is a terminal outcome (`completed` / `failed`),
// which is deterministic across replays; the step id `notify-outcome` is unchanged.
describe("outcome email - only for a terminal job status (fix round 1, Important 1)", () => {
  const T = Date.parse("2026-11-02T10:00:00.000Z");
  const HOUR = 3_600_000;

  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };

  /** The `postJob` row both functions read (a superset: publish needs less than retry). */
  function seedJob() {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
  }

  /** Result lookups served from the in-memory table: ids by platform, statuses for the recompute. */
  function serveResultsFrom(rows: Map<string, { status: string }>) {
    db.resultFindMany.mockImplementation(({ select }: { select: Record<string, boolean> }) =>
      Promise.resolve(
        [...rows.entries()].map(([id, row]) =>
          select.platform ? { id, platform: id.replace("result-", "") } : { status: row.status },
        ),
      ),
    );
  }

  type RunOut = { status: string; results: Array<{ platform: Platform; status: string }> };

  function publish(platforms: Platform[], step: FakeStep, runId = "run-1") {
    seedJob();
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    return handlerOf(publishToAllPlatforms)({ runId, event: publishEvent, step }) as Promise<RunOut>;
  }

  function retry(platforms: Platform[], step: FakeStep, runId = "run-1") {
    seedJob();
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    return handlerOf(retryPlatforms)({
      runId,
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step,
    }) as Promise<RunOut>;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe.each([
    ["publishToAllPlatforms", publish, "finalize-job"],
    ["retryPlatforms", retry, "finalize-retry"],
  ] as const)("%s", (_name, run, finalizeId) => {
    it.each([
      ["completed", false],
      ["failed", true],
    ] as const)("sends the email, once, after %s", async (finalStatus, platformFails) => {
      const rows = stubResultStore({ "result-x": {} });
      serveResultsFrom(rows);
      if (platformFails) {
        getPlatformClientMock.mockImplementation(() => ({
          publishVideo: vi.fn(async () => {
            throw Object.assign(new Error("nope"), { code: "X_TWEET_FAILED", status: 403 });
          }),
        }));
      }
      const step = fakeStep();

      await run(["x"], step);

      expect(step.outputs[finalizeId]).toMatchObject({ finalStatus });
      expect(step.sendEvent).toHaveBeenCalledTimes(1);
      expect(step.sendEvent).toHaveBeenCalledWith("notify-outcome", {
        id: "notify-job-1-run-1",
        name: "notification.requested",
        data: { userId: "user-1", postJobId: "job-1" },
      });
      expect(step.order.slice(-2)).toEqual([`run:${finalizeId}`, "sendEvent:notify-outcome"]);
    });

    it("sends NO event when the job is still in_progress (another result is pending)", async () => {
      // x succeeds in this run; youtube is another run's result: still pending,
      // and claimed by that run (a publish run claims every pending result it can
      // reach, so one nobody holds would be taken and settled here).
      const rows = stubResultStore({
        "result-x": {},
        "result-youtube": { status: "pending", claimRunId: "run-other" },
      });
      serveResultsFrom(rows);
      const step = fakeStep();

      const out = await run(["x"], step);

      expect(rows.get("result-x")).toMatchObject({ status: "success" });
      expect(step.outputs[finalizeId]).toMatchObject({ finalStatus: "in_progress", successCount: 1 });
      expect(out.status).toBe("in_progress");
      expect(step.sendEvent).not.toHaveBeenCalled();
      expect(step.order.some((entry) => entry.startsWith("sendEvent:"))).toBe(false);
      // The finalize itself still ran (the job's status is recorded).
      expect(step.order).toContain(`run:${finalizeId}`);
    });
  });

  // The review's flow, end to end: X fails and YouTube defers 20 h; the user retries
  // X while YouTube sleeps; 20 h later YouTube publishes.
  it("X fails, YouTube defers, the user retries X: the retry run is silent and the original run sends the one email", async () => {
    const rows = stubResultStore({ "result-x": {}, "result-youtube": {} });
    serveResultsFrom(rows);
    consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt: new Date(T + 20 * HOUR) });
    const calls: Record<string, number> = {};
    getPlatformClientMock.mockImplementation((platform: Platform) => ({
      publishVideo: vi.fn(async (ctx: PublishContext) => {
        publishCtxs.push(ctx);
        calls[platform] = (calls[platform] ?? 0) + 1;
        if (platform === "x" && calls.x === 1) {
          throw Object.assign(new Error("nope"), { code: "X_TWEET_FAILED", status: 403 });
        }
        return { externalPostId: `ext-${platform}` };
      }),
    }));
    const original = fakeStep();
    const retryStep = fakeStep();
    const retried: { out?: RunOut } = {};
    original.sleepUntil.mockImplementation(async (id: string) => {
      original.order.push(`sleepUntil:${id}`);
      // While YouTube sleeps: the retry route re-queues the failed X, and its run goes.
      Object.assign(rows.get("result-x")!, { status: "pending", claimRunId: null, errorCode: null });
      retried.out = await retry(["x"], retryStep, "run-2");
    });

    const originalOut = await publish(["x", "youtube"], original);

    // The retry run finalized with YouTube still pending: in_progress, and silent.
    expect(retried.out?.results).toEqual([{ platform: "x", status: "success" }]);
    expect(retryStep.outputs["finalize-retry"]).toMatchObject({ finalStatus: "in_progress" });
    expect(retryStep.sendEvent).not.toHaveBeenCalled();
    // The original run settles YouTube, finalizes `completed`, and emails once, last.
    expect(original.order).toEqual([
      "run:fetch-data",
      "run:publish-to-x",
      "run:publish-to-youtube",
      "sleepUntil:publish-to-youtube-wait-rl1",
      "run:publish-to-youtube-rl1",
      "run:finalize-job",
      "sendEvent:notify-outcome",
    ]);
    expect(original.outputs["finalize-job"]).toMatchObject({ finalStatus: "completed", successCount: 2 });
    expect(original.sendEvent).toHaveBeenCalledTimes(1);
    expect(original.sendEvent).toHaveBeenCalledWith(
      "notify-outcome",
      expect.objectContaining({ id: "notify-job-1-run-1" }),
    );
    expect(originalOut.status).toBe("completed");
  });

  it("the original run on its own: YouTube defers then succeeds - still one email, after the final finalize", async () => {
    const rows = stubResultStore({ "result-x": {}, "result-youtube": {} });
    serveResultsFrom(rows);
    consumeSlotMock.mockResolvedValueOnce({ allowed: false, resetAt: new Date(T + 20 * HOUR) });
    getPlatformClientMock.mockImplementation((platform: Platform) => ({
      publishVideo: vi.fn(async () => ({ externalPostId: `ext-${platform}` })),
    }));
    const step = fakeStep();

    await publish(["x", "youtube"], step);

    expect(step.sendEvent).toHaveBeenCalledTimes(1);
    expect(step.order.filter((entry) => entry.startsWith("run:finalize"))).toEqual(["run:finalize-job"]);
    expect(step.order.slice(-2)).toEqual(["run:finalize-job", "sendEvent:notify-outcome"]);
    expect(step.order.indexOf("run:publish-to-youtube-rl1")).toBeLessThan(
      step.order.indexOf("run:finalize-job"),
    );
    expect(step.outputs["finalize-job"]).toMatchObject({ finalStatus: "completed" });
  });
});

// 2026-11-01 scale audit (jobs, notifications): the outcome mailer is throttled
// under Resend's 10 req/s team limit (V18) and retries a 429 / 5xx instead of
// dropping the email (V5, V8).
describe("sendNotification - throttle, retries and idempotent delivery", () => {
  const optsOf = () => (sendNotification as unknown as { opts: Record<string, unknown> }).opts;
  const event = {
    name: "notification.requested",
    data: { userId: "user-1", postJobId: "job-1" },
  };

  beforeEach(() => {
    deliverNotificationMock.mockReset();
    deliverNotificationMock.mockResolvedValue(undefined);
  });

  it("keeps its id and is throttled to 8 run starts a second, with 4 retries", () => {
    const opts = optsOf();

    expect(opts.id).toBe("send-notification");
    expect(opts.throttle).toEqual({ limit: 8, period: "1s", burst: 1 });
    expect(opts.retries).toBe(4);
  });

  // Review 2: the email's key is the outcome's (job + publish attempt, built in
  // deliverPostOutcomeNotification), never the run's: two runs announcing one
  // attempt send one email.
  it("delivers inside the deliver-notification step, passing no run-scoped key", async () => {
    const step = fakeStep();

    const out = await handlerOf(sendNotification)({ event, step });

    expect(out).toEqual({ postJobId: "job-1" });
    expect(step.order).toEqual(["run:deliver-notification"]);
    expect(deliverNotificationMock).toHaveBeenCalledTimes(1);
    expect(deliverNotificationMock).toHaveBeenCalledWith({ userId: "user-1", postJobId: "job-1" });
  });

  it("another run for the same job asks for the same delivery (the attempt decides the key)", async () => {
    await handlerOf(sendNotification)({ event, step: fakeStep(), runId: "run-2" });

    expect(deliverNotificationMock).toHaveBeenCalledWith({ userId: "user-1", postJobId: "job-1" });
  });

  it("a retryable delivery error makes the deliver-notification step reject, so Inngest retries it", async () => {
    deliverNotificationMock.mockRejectedValueOnce(new EmailRetryableError("Resend send failed (status 503)"));

    await expect(handlerOf(sendNotification)({ event, step: fakeStep() })).rejects.toBeInstanceOf(
      EmailRetryableError,
    );
  });

  // R5-client-journey L3 review: half of a Feed and Story pair whose other half
  // is still publishing waits (a durable sleep) and then delivers again, so the
  // pair never ends without an email.
  it("waits for the other half of a pair until the time deliver names, then delivers once more", async () => {
    deliverNotificationMock
      .mockResolvedValueOnce({ waitUntil: "2026-11-14T15:00:00.000Z" })
      .mockResolvedValueOnce({});
    const step = fakeStep();

    await handlerOf(sendNotification)({ event, step });

    expect(step.order).toEqual([
      "run:deliver-notification",
      "sleepUntil:wait-for-pair",
      "run:deliver-after-pair-wait",
    ]);
    expect(step.sleepUntil).toHaveBeenCalledWith("wait-for-pair", "2026-11-14T15:00:00.000Z");
    expect(deliverNotificationMock.mock.calls.map((call) => call[0])).toEqual([
      { userId: "user-1", postJobId: "job-1" },
      { userId: "user-1", postJobId: "job-1", afterPairWait: true },
    ]);
  });

  it("waits at most once, even if the second delivery asks again", async () => {
    deliverNotificationMock.mockResolvedValue({ waitUntil: "2026-11-14T15:00:00.000Z" });
    const step = fakeStep();

    await handlerOf(sendNotification)({ event, step });

    expect(step.order).toEqual([
      "run:deliver-notification",
      "sleepUntil:wait-for-pair",
      "run:deliver-after-pair-wait",
    ]);
  });
});

describe("usage limits - the workspace's X and YouTube limits in the platform step", () => {
  const publishEvent = {
    name: "post/publish.requested",
    data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
  };
  const X_REFUSAL = {
    errorCode: "X_MONTHLY_LIMIT",
    errorMessage: "This workspace has used its 30 X posts for November. X posts start again on 1 December.",
  };
  const YOUTUBE_REFUSAL = {
    errorCode: "YOUTUBE_WORKSPACE_DAILY_LIMIT",
    errorMessage:
      "This workspace has reached its limit of 10 YouTube uploads for today. Retry this upload tomorrow.",
  };

  type RunOut = { status: string; results: Array<{ platform: Platform; status: string; error?: string }> };

  function publishRun(
    platforms: Platform[],
    media: Record<string, unknown> = { id: "media-1", baseCaption: "c", deletedAt: null },
  ) {
    const step = fakeStep();
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: WORKSPACE.id });
    db.mediaItemFindUnique.mockResolvedValue(media);
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({ event: publishEvent, step }) as Promise<RunOut>;
  }

  /** A video post (only a video can carry a saved X upload). */
  const VIDEO = {
    id: "media-1",
    baseCaption: "c",
    deletedAt: null,
    mimeType: "video/mp4",
    sizeBytes: 80 * 1024 * 1024,
  };

  /** The `data` of each result write, by result id. */
  function writesFor(resultId: string): Array<Record<string, unknown>> {
    return db.resultUpdate.mock.calls
      .map((c) => c[0] as { where: { id: string }; data: Record<string, unknown> })
      .filter((c) => c.where.id === resultId)
      .map((c) => c.data);
  }

  it("under the limits nothing changes: both platforms publish", async () => {
    const out = await publishRun(["x", "youtube"]);

    expect(checkXLimitMock).toHaveBeenCalledWith(WORKSPACE.id);
    expect(checkYoutubeLimitMock).toHaveBeenCalledWith(WORKSPACE.id);
    expect(publishCtxs.map((c) => c.socialConnection.platform).sort()).toEqual(["x", "youtube"]);
    expect(consumeSlotMock).toHaveBeenCalledTimes(1);
    expect(out.results).toEqual([
      { platform: "x", status: "success" },
      { platform: "youtube", status: "success" },
    ]);
  });

  // R5-security M1 (review): the X post counts for its X account from the
  // moment it publishes, so a later disconnect or move cannot lose it.
  it("an X success writes its usage row with the X account, in the result's transaction", async () => {
    db.connectionFindUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve({ ...connectionRow(where.id.replace("conn-", "") as Platform), accountIdentifier: "x-account-7" }),
    );

    await publishRun(["x", "instagram"]);

    expect(db.usageCreateMany).toHaveBeenCalledTimes(1);
    expect(db.usageCreateMany).toHaveBeenCalledWith({
      data: [
        {
          kind: "x_post",
          userId: "user-1",
          workspaceId: WORKSPACE.id,
          platform: "x",
          accountId: "x-account-7",
          sourceId: "result-x",
          at: expect.any(Date),
        },
      ],
      skipDuplicates: true,
    });
    expect(writesFor("result-x")).toEqual([expect.objectContaining({ status: "success", externalPostId: "ext-x" })]);
  });

  it("at the X limit the X result fails with X_MONTHLY_LIMIT, the X client is never called, and another platform still publishes", async () => {
    const notifyOwners = vi.fn().mockResolvedValue(undefined);
    checkXLimitMock.mockResolvedValue({ ...X_REFUSAL, notifyOwners });

    const out = await publishRun(["x", "instagram"]);

    expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["instagram"]);
    expect(writesFor("result-x")).toEqual([
      { status: "failed", ...X_REFUSAL, ...CLEARS_STATE, ...HEARTBEAT },
    ]);
    expect(writesFor("result-instagram")).toEqual([
      expect.objectContaining({ status: "success", externalPostId: "ext-instagram" }),
    ]);
    expect(out.results).toEqual([
      { platform: "x", status: "failed", error: X_REFUSAL.errorMessage },
      { platform: "instagram", status: "success" },
    ]);
    // The X check is X's only: it never runs for another platform.
    expect(checkXLimitMock).toHaveBeenCalledTimes(1);
    expect(releaseSpy).not.toHaveBeenCalled();
    // The owners are told only after the result is recorded.
    expect(notifyOwners).toHaveBeenCalledTimes(1);
    const xFinalize = db.resultUpdate.mock.calls.findIndex((c) => (c[0] as { where: { id: string } }).where.id === "result-x");
    expect(db.resultUpdate.mock.invocationCallOrder[xFinalize]).toBeLessThan(notifyOwners.mock.invocationCallOrder[0]);
  });

  it("at the YouTube limit the YouTube result fails with YOUTUBE_WORKSPACE_DAILY_LIMIT, spends no app-wide slot, and another platform still publishes", async () => {
    const notifyOwners = vi.fn().mockResolvedValue(undefined);
    checkYoutubeLimitMock.mockResolvedValue({ ...YOUTUBE_REFUSAL, notifyOwners });

    const out = await publishRun(["x", "youtube"]);

    expect(consumeSlotMock).not.toHaveBeenCalled();
    expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["x"]);
    expect(writesFor("result-youtube")).toEqual([
      { status: "failed", ...YOUTUBE_REFUSAL, ...CLEARS_STATE, ...HEARTBEAT },
    ]);
    expect(out.results).toEqual([
      { platform: "x", status: "success" },
      { platform: "youtube", status: "failed", error: YOUTUBE_REFUSAL.errorMessage },
    ]);
    // Not a deferral: nothing waits for a reset.
    expect(releaseSpy).not.toHaveBeenCalled();
    const ytFinalize = db.resultUpdate.mock.calls.findIndex(
      (c) => (c[0] as { where: { id: string } }).where.id === "result-youtube",
    );
    expect(db.resultUpdate.mock.invocationCallOrder[ytFinalize]).toBeLessThan(notifyOwners.mock.invocationCallOrder[0]);
  });

  it("an X upload that has already begun (saved chunked state of this run) is never refused: the continuation proceeds", async () => {
    checkXLimitMock.mockResolvedValue({ ...X_REFUSAL, notifyOwners: vi.fn() });
    const load = vi.fn(async (kind: string) =>
      kind === "x_chunked" ? { data: { mediaId: "m-1", nextSegment: 3 } } : null,
    );
    uploadStateMocks.createStore.mockImplementation(() => ({ load, save: vi.fn(), clear: vi.fn() }));

    const out = await publishRun(["x"], VIDEO);

    expect(load).toHaveBeenCalledWith("x_chunked");
    expect(checkXLimitMock).not.toHaveBeenCalled();
    expect(publishCtxs.map((c) => c.socialConnection.platform)).toEqual(["x"]);
    expect(out.results).toEqual([{ platform: "x", status: "success" }]);
  });

  it("an X video step with no saved upload is checked", async () => {
    const load = vi.fn(async () => null);
    uploadStateMocks.createStore.mockImplementation(() => ({ load, save: vi.fn(), clear: vi.fn() }));

    await publishRun(["x"], VIDEO);

    expect(load).toHaveBeenCalledWith("x_chunked");
    expect(checkXLimitMock).toHaveBeenCalledTimes(1);
  });

  it("the YouTube check runs only where a slot would be spent: not for a saved upload session of this run", async () => {
    uploadStateMocks.createStore.mockImplementation(() => ({
      load: vi.fn().mockResolvedValue({ secret: { sessionUri: "sealed" }, data: {} }),
      save: vi.fn(),
      clear: vi.fn(),
    }));

    await publishRun(["youtube"]);

    expect(checkYoutubeLimitMock).not.toHaveBeenCalled();
    expect(consumeSlotMock).not.toHaveBeenCalled();
  });
});

// 07a: several photos in one post. The context carries the post's photos in
// order as `mediaItems`; `mediaItem` stays the first. No client reads the list yet.
describe("publish functions - a post's photos (07a)", () => {
  const PHOTO_SENTENCE = "One of this post's photos is no longer available.";
  const photo = (id: string, deletedAt: string | null = null) => ({
    id,
    baseCaption: "c",
    perPlatformOverrides: null,
    mimeType: "image/jpeg",
    deletedAt,
  });
  const JOB = {
    id: "job-1",
    workspaceId: WORKSPACE.id,
    mediaItemId: "m1",
    baseCaption: "c",
    perPlatformOverrides: null,
    publishMetadata: null,
  };

  /** The job row, and (for a select, i.e. loadPostMediaItems) its photo rows. */
  function stubJob(photos: Array<ReturnType<typeof photo>> | null, positions?: number[]) {
    db.postJobFindUnique.mockImplementation((args: { select?: unknown }) => {
      if (!args.select) return Promise.resolve({ ...JOB, _count: { media: photos ? photos.length : 0 } });
      return Promise.resolve({
        mediaItemId: "m1",
        mediaItem: photo("m1"),
        media: (photos ?? []).map((p, i) => ({ position: positions?.[i] ?? i, mediaItem: p })),
      });
    });
  }

  function publish(data: Record<string, unknown> = {}) {
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "m1", baseCaption: "c", perPlatformOverrides: null, ...data },
      },
      step: fakeStep(),
    });
  }

  function retry() {
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
      step: fakeStep(),
    });
  }

  beforeEach(() => {
    db.mediaItemFindUnique.mockResolvedValue(photo("m1"));
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
  });

  it("a single-photo post: mediaItems is the one media item, loaded the same way as before", async () => {
    stubJob(null);

    await publish();

    // The list entry carries no caption fields (captions come from the post).
    expect(ctxFor("x").mediaItems).toEqual([
      { ...ctxFor("x").mediaItem, baseCaption: "", perPlatformOverrides: null },
    ]);
    expect(ctxFor("x").mediaItem.id).toBe("m1");
    // No photo-row lookup for a post without rows.
    expect(db.postJobFindUnique).toHaveBeenCalledTimes(1);
  });

  it("a first publish carries the photos in order, mediaItem the first", async () => {
    stubJob([photo("m1"), photo("m2"), photo("m3")]);

    await publish();

    expect(ctxFor("x").mediaItems.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(ctxFor("x").mediaItem.id).toBe("m1");
  });

  it("a scheduled post (the scanner's event) carries the photos in order", async () => {
    stubJob([photo("m1"), photo("m2")]);

    await publish({ workspaceId: WORKSPACE.id, immediate: false });

    expect(ctxFor("x").mediaItems.map((m) => m.id)).toEqual(["m1", "m2"]);
  });

  it("a retry carries the photos in order", async () => {
    stubJob([photo("m1"), photo("m2"), photo("m3")]);

    await retry();

    expect(ctxFor("x").mediaItems.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
    expect(ctxFor("x").mediaItem.id).toBe("m1");
  });

  it("a single-photo retry carries the one item", async () => {
    stubJob(null);

    await retry();

    expect(ctxFor("x").mediaItems).toEqual([
      { ...ctxFor("x").mediaItem, baseCaption: "", perPlatformOverrides: null },
    ]);
  });

  it.each(["fetch-data", "fetch-retry-data"])(
    "the %s output for a ten-photo post with long captions stays small",
    async (stepId) => {
    const longCaption = "c".repeat(10_000);
    const overrides = { x: "o".repeat(10_000), linkedin: "l".repeat(10_000) };
    const long = (id: string) => ({ ...photo(id), baseCaption: longCaption, perPlatformOverrides: overrides });
    const photos = Array.from({ length: 10 }, (_, i) => long(`m${i + 1}`));
    db.mediaItemFindUnique.mockResolvedValue(photos[0]);
    db.postJobFindUnique.mockImplementation((args: { select?: unknown }) =>
      Promise.resolve(
        args.select
          ? { mediaItemId: "m1", mediaItem: photos[0], media: photos.map((p, i) => ({ position: i, mediaItem: p })) }
          : { ...JOB, _count: { media: 10 } },
      ),
    );
    const step = fakeStep();

    await (stepId === "fetch-data"
      ? handlerOf(publishToAllPlatforms)({
          event: {
            name: "post/publish.requested",
            data: { postJobId: "job-1", userId: "user-1", mediaItemId: "m1", baseCaption: "c", perPlatformOverrides: null },
          },
          step,
        })
      : handlerOf(retryPlatforms)({
          event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
          step,
        }));

    const output = step.outputs[stepId] as { mediaItem: unknown; mediaItems: Array<Record<string, unknown>> };
    // `mediaItem` stays whole (saved runs and a rollback read it); the ten list
    // entries add only their file fields.
    expect(output.mediaItem).toEqual(JSON.parse(JSON.stringify(photos[0])));
    expect(output.mediaItems.map((m) => m.id)).toEqual(photos.map((p) => p.id));
    for (const entry of output.mediaItems) {
      expect(entry.baseCaption).toBe("");
      expect(entry.perPlatformOverrides).toBeNull();
    }
    const total = JSON.stringify(output).length;
    const oneFullItem = JSON.stringify(output.mediaItem).length;
    expect(oneFullItem).toBeGreaterThan(30_000);
    expect(total - oneFullItem).toBeLessThan(5_000);
    },
  );

  it("a deleted second photo fails the post's results with the sentence and publishes nothing", async () => {
    stubJob([photo("m1"), photo("m2", "2026-11-01T00:00:00.000Z")]);

    const error = await publish().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NonRetriableError);
    expect((error as Error).message).toBe(PHOTO_SENTENCE);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", {
      errorCode: "MEDIA_UNAVAILABLE",
      errorMessage: PHOTO_SENTENCE,
    });
    expect(publishCtxs).toHaveLength(0);
  });

  // Review round 2, item 1: Send again (or any publish) of a post whose single
  // file the retention sweep removed ends early with the plain sentence, instead
  // of every platform failing on a missing file.
  it("a post whose media was swept fails its results with the media-gone sentence and publishes nothing", async () => {
    stubJob(null);
    db.mediaItemFindUnique.mockResolvedValue(photo("m1", "2026-11-01T00:00:00.000Z"));

    const error = await publish().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NonRetriableError);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", {
      errorCode: "MEDIA_UNAVAILABLE",
      errorMessage: "The media for this post is no longer available. Recreate the post.",
    });
    expect(publishCtxs).toHaveLength(0);
  });

  it("a photo whose row is gone fails the post's results the same way", async () => {
    stubJob([photo("m1"), photo("m3")], [0, 2]);

    const error = await publish().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(NonRetriableError);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", {
      errorCode: "MEDIA_UNAVAILABLE",
      errorMessage: PHOTO_SENTENCE,
    });
    expect(publishCtxs).toHaveLength(0);
  });

  it("a retry with a deleted second photo fails the retried results with the sentence", async () => {
    stubJob([photo("m1"), photo("m2", "2026-11-01T00:00:00.000Z")]);

    await retry();

    expect(failPendingMock).toHaveBeenCalledWith(
      "job-1",
      { errorCode: "MEDIA_UNAVAILABLE", errorMessage: PHOTO_SENTENCE },
      { platforms: ["x"] },
    );
    expect(publishCtxs).toHaveLength(0);
  });

  it("a run whose fetch-data output was memoized before this release still publishes the one item", async () => {
    stubJob(null);
    const step = fakeStep();
    const realRun = step.run.getMockImplementation()!;
    step.run.mockImplementation(async (id: string, cb: () => unknown) => {
      const out = await realRun(id, cb);
      if (id !== "fetch-data") return out;
      const older = { ...(out as Record<string, unknown>) };
      delete older.mediaItems;
      return older;
    });

    await handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "m1", baseCaption: "c", perPlatformOverrides: null },
      },
      step,
    });

    expect(ctxFor("x").mediaItems).toEqual([
      { ...ctxFor("x").mediaItem, baseCaption: "", perPlatformOverrides: null },
    ]);
  });
});

// 20: tracking tags. Each platform's step gets its own footer, tagged for that
// platform when the workspace has the setting on; with it off every caption is
// what it was before (the footer built once, without a platform).
describe("publish functions - tracking tags on the website link (20)", () => {
  const SITE = { id: "ws-1", companyWebsite: "vibesurfschool.com", defaultHashtags: "#surf" };
  const TRACKED = { ...SITE, trackWebsiteLinks: true };
  const UNTRACKED = { ...SITE, trackWebsiteLinks: false };
  const tagged = (source: string) =>
    `For more info visit vibesurfschool.com/?utm_source=${source}&utm_medium=social&utm_campaign=vibesocials`;
  const PLATFORMS: Platform[] = ["x", "linkedin", "facebook_page", "instagram"];

  beforeEach(() => {
    db.mediaItemFindUnique.mockResolvedValue({
      id: "media-1",
      baseCaption: "Media caption",
      perPlatformOverrides: null,
      deletedAt: null,
      mimeType: "image/jpeg",
    });
    db.connectionFindMany.mockResolvedValue(PLATFORMS.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(PLATFORMS);
  });

  function publish(perPlatformOverrides: Partial<Record<Platform, string>> | null) {
    db.postJobFindUnique.mockResolvedValue({ id: "job-1", workspaceId: "ws-1" });
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: {
          postJobId: "job-1",
          userId: "user-1",
          mediaItemId: "media-1",
          baseCaption: "Waves",
          perPlatformOverrides,
        },
      },
      step: fakeStep(),
    });
  }

  function retry(perPlatformOverrides: Partial<Record<Platform, string>> | null) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: "ws-1",
      mediaItemId: "media-1",
      baseCaption: "Waves",
      perPlatformOverrides,
      publishMetadata: null,
    });
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: PLATFORMS } },
      step: fakeStep(),
    });
  }

  for (const [name, run] of [
    ["publishToAllPlatforms", publish],
    ["retryPlatforms", retry],
  ] as const) {
    describe(name, () => {
      it("reads the setting with the footer fields", async () => {
        db.workspaceFindUnique.mockResolvedValue(TRACKED);
        await run(null);
        expect(db.workspaceFindUnique).toHaveBeenCalledWith({
          where: { id: "ws-1" },
          // Pause (2026-11-10): the pause columns are read too, never memoized.
          select: {
            id: true,
            companyWebsite: true,
            defaultHashtags: true,
            trackWebsiteLinks: true,
            websiteLine: true,
            pausedAt: true,
            pausedReason: true,
          },
        });
      });

      it("with the setting on, gives each platform its own tagged footer", async () => {
        db.workspaceFindUnique.mockResolvedValue(TRACKED);
        await run(null);
        expect(ctxFor("x").caption).toBe(`Waves\n\n${tagged("x")}\n\n#surf`);
        expect(ctxFor("linkedin").caption).toBe(`Waves\n\n${tagged("linkedin")}\n\n#surf`);
        expect(ctxFor("facebook_page").caption).toBe(`Waves\n\n${tagged("facebook")}\n\n#surf`);
        // Links in Instagram captions cannot be clicked: never tagged.
        expect(ctxFor("instagram").caption).toBe(
          "Waves\n\nFor more info visit vibesurfschool.com\n\n#surf",
        );
      });

      it("with the setting on, tags a per-platform caption's footer for that platform", async () => {
        db.workspaceFindUnique.mockResolvedValue(TRACKED);
        await run({ linkedin: "Own LinkedIn text" });
        expect(ctxFor("linkedin").caption).toBe(`Own LinkedIn text\n\n${tagged("linkedin")}\n\n#surf`);
        expect(ctxFor("x").caption).toBe(`Waves\n\n${tagged("x")}\n\n#surf`);
      });

      // Fix round 1: the tags never cost the post its text. X weighs the tagged
      // link 23, like the plain one (lib/xWeightedLength.ts); one over the limit
      // drops the hashtags first and keeps the tagged link. The preview agrees.
      it("on X, tags up to the limit and drops the hashtags one character over", async () => {
        db.workspaceFindUnique.mockResolvedValue(TRACKED);
        // "\n\nFor more info visit " 22 + link 23 + "\n\n#surf" 7.
        const room = 280 - 52;
        for (const [length, expectHashtags] of [
          [room - 1, true],
          [room, true],
          [room + 1, false],
        ] as const) {
          publishCtxs.length = 0;
          const text = "a".repeat(length);
          await run({ x: text });
          const sent = ctxFor("x").caption;
          expect(sent).toBe(
            expectHashtags ? `${text}\n\n${tagged("x")}\n\n#surf` : `${text}\n\n${tagged("x")}`,
          );
          expect(computeTweetText(sent)).toBe(
            buildPlatformPreview({ platform: "x", caption: "Waves", override: text, user: TRACKED }).rendered,
          );
          expect(computeTweetText(sent)).toBe(sent);
        }
      });

      it("with the setting off, every caption equals today's", async () => {
        for (const workspace of [UNTRACKED, SITE]) {
          publishCtxs.length = 0;
          db.workspaceFindUnique.mockResolvedValue(workspace);
          await run({ linkedin: "Own LinkedIn text" });
          for (const platform of PLATFORMS) {
            const text = platform === "linkedin" ? "Own LinkedIn text" : "Waves";
            expect(ctxFor(platform).caption).toBe(buildCaptionWithFooter(text, workspace));
            expect(ctxFor(platform).caption).toBe(`${text}\n\nFor more info visit vibesurfschool.com\n\n#surf`);
          }
        }
      });

      // R96-L: the workspace's own Website line, as Settings and the preview show it.
      it("sends the workspace's Website line before the website, and the website alone when it is empty", async () => {
        db.workspaceFindUnique.mockResolvedValue({ ...UNTRACKED, websiteLine: "Más información en" });
        await run({ linkedin: "Own LinkedIn text" });
        expect(ctxFor("x").caption).toBe("Waves\n\nMás información en vibesurfschool.com\n\n#surf");
        expect(ctxFor("linkedin").caption).toBe("Own LinkedIn text\n\nMás información en vibesurfschool.com\n\n#surf");

        publishCtxs.length = 0;
        db.workspaceFindUnique.mockResolvedValue({ ...TRACKED, websiteLine: "" });
        await run(null);
        expect(ctxFor("x").caption).toBe(`Waves\n\n${tagged("x").replace("For more info visit ", "")}\n\n#surf`);
        expect(ctxFor("instagram").caption).toBe("Waves\n\nvibesurfschool.com\n\n#surf");
      });
    });
  }
});

// Pause (2026-11-10): a paused workspace's due post publishes nothing. Its
// pending results are failed WORKSPACE_PAUSED, like the no-connections path, and
// no outcome email is enqueued. A workspace that is not paused runs exactly the
// steps, with exactly the outputs, it ran before.
describe("publishToAllPlatforms and retryPlatforms — paused workspace", () => {
  const PAUSED_FAILURE = {
    errorCode: "WORKSPACE_PAUSED",
    errorMessage: "Not published: this workspace was paused.",
  };
  const PAUSED_AT = new Date("2026-11-10T08:00:00Z");

  function setUp(workspace: Record<string, unknown>) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: "media-1",
      baseCaption: "Waves",
      perPlatformOverrides: null,
      publishMetadata: null,
    });
    db.workspaceFindUnique.mockResolvedValue(workspace);
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "Waves", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-x", platform: "x" },
      { id: "conn-linkedin", platform: "linkedin" },
    ]);
    stubResults(["x", "linkedin"]);
    failPendingMock.mockResolvedValue({ failedCount: 2, unconfirmedCount: 0, status: "failed" });
  }

  function publish(step: FakeStep) {
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "Waves", perPlatformOverrides: null },
      },
      step,
    });
  }

  function retry(step: FakeStep) {
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x", "linkedin"] } },
      step,
    });
  }

  it("publish: reads the pause fields with the footer fields", async () => {
    setUp({ ...WORKSPACE, pausedAt: null, pausedReason: null });
    await publish(fakeStep());
    expect(db.workspaceFindUnique).toHaveBeenCalledWith({
      where: { id: "ws-1" },
      select: {
        id: true,
        companyWebsite: true,
        defaultHashtags: true,
        trackWebsiteLinks: true,
        websiteLine: true,
        pausedAt: true,
        pausedReason: true,
      },
    });
  });

  it("publish: a paused workspace publishes nothing, fails its pending results and sends no outcome email", async () => {
    setUp({ ...WORKSPACE, pausedAt: PAUSED_AT, pausedReason: "Unpaid invoice." });
    const step = fakeStep();

    const out = await publish(step);

    expect(step.order).toEqual(["run:fetch-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenCalledTimes(1);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", PAUSED_FAILURE);
    expect(getPlatformClientMock).not.toHaveBeenCalled();
    expect(publishCtxs).toEqual([]);
    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(out).toEqual({ error: "Workspace paused" });
    // The memoized output says only that it was paused: no reason, no rows.
    expect(step.outputs["fetch-data"]).toEqual({ paused: true });
  });

  it("publish: a workspace that is not paused runs the same steps with the same outputs as before", async () => {
    setUp({ ...WORKSPACE, pausedAt: null, pausedReason: null });
    const step = fakeStep();

    await publish(step);

    expect(step.order).toEqual([
      "run:fetch-data",
      "run:publish-to-x",
      "run:publish-to-linkedin",
      "run:finalize-job",
      "sendEvent:notify-outcome",
    ]);
    const fetched = step.outputs["fetch-data"] as Record<string, unknown>;
    expect(Object.keys(fetched).sort()).toEqual(
      ["mediaItem", "mediaItems", "resultRecords", "socialConnections", "user", "workspace"].sort(),
    );
    // The pause columns are read but never memoized: the workspace output is today's.
    expect(fetched.workspace).toEqual(WORKSPACE);
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it("retry: a paused workspace retries nothing and fails only the re-queued platforms", async () => {
    setUp({ ...WORKSPACE, pausedAt: PAUSED_AT, pausedReason: "Unpaid invoice." });
    const step = fakeStep();

    const out = await retry(step);

    expect(step.order).toEqual(["run:fetch-retry-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", PAUSED_FAILURE, { platforms: ["x", "linkedin"] });
    expect(publishCtxs).toEqual([]);
    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(out).toEqual({ postJobId: "job-1", error: "Workspace paused" });
    expect(step.outputs["fetch-retry-data"]).toEqual({ paused: true });
  });

  it("retry: a workspace that is not paused runs the same steps with the same outputs as before", async () => {
    setUp({ ...WORKSPACE, pausedAt: null, pausedReason: null });
    const step = fakeStep();

    await retry(step);

    expect(step.order).toEqual([
      "run:fetch-retry-data",
      "run:retry-x",
      "run:retry-linkedin",
      "run:finalize-retry",
      "sendEvent:notify-outcome",
    ]);
    const fetched = step.outputs["fetch-retry-data"] as Record<string, unknown>;
    expect(Object.keys(fetched).sort()).toEqual(
      [
        "captionSource",
        "connections",
        "mediaItem",
        "mediaItems",
        "photoUnavailable",
        "publishMetadata",
        "resultRecords",
        "user",
        "workspace",
      ].sort(),
    );
    expect(fetched.workspace).toEqual(WORKSPACE);
  });
});

// Red team follow-up 2026-12-24: the pause was read once, in the memoized setup
// step, so a post waiting on a platform limit still went out hours after its
// workspace was paused. Every re-run of a platform step reads it again.
describe("a workspace paused while a post waits - re-runs read the pause again", () => {
  const PAUSED = { ...WORKSPACE, pausedAt: new Date("2026-12-24T08:00:00Z"), pausedReason: "Unpaid invoice." };
  const OPEN = { ...WORKSPACE, pausedAt: null, pausedReason: null };
  const PAUSED_FAILURE = { errorCode: "WORKSPACE_PAUSED", errorMessage: "Not published: this workspace was paused." };

  /** The first call on `platform` waits as `first` says and the workspace changes to `then`; later calls post. */
  function waitThen(platform: Platform, first: () => unknown, then: Record<string, unknown>) {
    let calls = 0;
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1", workspaceId: WORKSPACE.id, mediaItemId: "media-1",
      baseCaption: "c", perPlatformOverrides: null, publishMetadata: null,
    });
    db.workspaceFindUnique.mockResolvedValue(OPEN);
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "c", deletedAt: null, mimeType: "video/mp4" });
    db.connectionFindMany.mockResolvedValue([{ id: `conn-${platform}`, platform }]);
    stubResults([platform]);
    getPlatformClientMock.mockImplementation(() => ({
      publishVideo: vi.fn(async () => {
        calls += 1;
        if (calls > 1) return { externalPostId: "ext-1" };
        db.workspaceFindUnique.mockResolvedValue(then);
        return first();
      }),
    }));
    return () => calls;
  }

  const limitedOnce = (platform: Platform) => () => {
    throw rateLimitedError(platform, "rate_limited", Date.now() + 3_600_000);
  };
  const continueOnce = () => ({ continuation: { resumeAt: null } });

  const run = (kind: "publish" | "retry", platform: Platform, step: FakeStep) =>
    kind === "publish"
      ? handlerOf(publishToAllPlatforms)({
          event: {
            name: "post/publish.requested",
            data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
          },
          step,
        })
      : handlerOf(retryPlatforms)({
          event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: [platform] } },
          step,
        });

  it.each([
    ["publish", "a rate-limit wait", limitedOnce("x"), "publish-to-x-rl1"],
    ["publish", "an upload continuation", continueOnce, "publish-to-x-c1"],
    ["retry", "a rate-limit wait", limitedOnce("x"), "retry-x-rl1"],
    ["retry", "an upload continuation", continueOnce, "retry-x-c1"],
  ] as const)("%s: after %s nothing is posted and the result says the workspace was paused", async (kind, _wait, first, stepId) => {
    const calls = waitThen("x", first, PAUSED);
    const step = fakeStep();

    await run(kind, "x", step);

    expect(calls()).toBe(1);
    // The same step id as before, so a run asleep at deploy time replays unchanged.
    expect(step.order).toContain(`run:${stepId}`);
    expect(step.outputs[stepId]).toEqual({ platform: "x", status: "failed", error: PAUSED_FAILURE.errorMessage });
    expect(db.resultUpdate.mock.calls.at(-1)?.[0]).toMatchObject({
      where: { id: "result-x", claimRunId: "run-1", status: "pending" },
      data: { status: "failed", ...PAUSED_FAILURE },
    });
  });

  it("a workspace that is still open posts after the wait", async () => {
    const calls = waitThen("x", limitedOnce("x"), OPEN);
    const step = fakeStep();
    await run("publish", "x", step);
    expect(calls()).toBe(2);
    expect(step.outputs["publish-to-x-rl1"]).toEqual({ platform: "x", status: "success" });
  });

  it("a result another run settled during the wait is left alone, not failed as paused", async () => {
    waitThen("x", limitedOnce("x"), PAUSED);
    db.resultUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    db.resultFindUnique.mockResolvedValue({ status: "success", claimRunId: null });
    const step = fakeStep();
    await run("publish", "x", step);
    expect(step.outputs["publish-to-x-rl1"]).toEqual({ platform: "x", status: "skipped" });
    expect(db.resultUpdate.mock.calls.filter((c) => c[0].data.status === "failed")).toEqual([]);
  });

  it("a failed read of the pause is thrown before the claim, so the step can simply run again", async () => {
    waitThen("x", limitedOnce("x"), PAUSED);
    const step = fakeStep();
    step.sleepUntil.mockImplementation(async () => {
      db.workspaceFindUnique.mockRejectedValue(new Error("db down"));
    });
    await expect(run("publish", "x", step)).rejects.toThrow("db down");
    // Only the first step's claim: none is left for the retried step to find.
    expect(db.resultUpdateMany.mock.calls.filter((c) => c[0].data.claimRunId === "run-1")).toHaveLength(1);
  });

  it.each([
    [100, 2, { status: "success" }],
    [60, 1, { status: "failed", error: PAUSED_FAILURE.errorMessage }],
  ])("YouTube with %i of 100 bytes confirmed: the client runs %i time(s)", async (confirmedBytes, expectedCalls, outcome) => {
    uploadStateMocks.createStore.mockImplementation(() => ({
      load: async () => ({ data: { totalBytes: 100, confirmedBytes }, secret: { sessionUri: "https://upload.example/s" } }),
      save: async () => {},
      clear: async () => {},
    }));
    const calls = waitThen("youtube", continueOnce, PAUSED);
    const step = fakeStep();
    await run("publish", "youtube", step);
    expect(calls()).toBe(expectedCalls);
    expect(step.outputs["publish-to-youtube-c1"]).toEqual({ platform: "youtube", ...outcome });
  });
});

// 21a: with billing on, a workspace whose trial or plan ended is blocked like a
// paused one, with its own sentence on the results. The plan columns are read
// in the same query and, like the pause columns, never memoized: a workspace
// that is not blocked runs the same steps with the same outputs as today.
describe("publishToAllPlatforms and retryPlatforms — plan ended (billing on)", () => {
  const PLAN_FAILURE = {
    errorCode: "PLAN_ENDED",
    errorMessage: "Not published: this workspace has no active plan.",
  };
  const NOW = new Date("2026-12-10T12:00:00Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const BILLING_ROW = {
    pausedAt: null,
    pausedReason: null,
    billingExempt: false,
    plan: null,
    planStatus: null,
    trialEndsAt: new Date(NOW.getTime() - DAY_MS),
    currentPeriodEnd: null,
  };
  const SELECT_WITH_BILLING = {
    id: true,
    companyWebsite: true,
    defaultHashtags: true,
    trackWebsiteLinks: true,
    websiteLine: true,
    pausedAt: true,
    pausedReason: true,
    billingExempt: true,
    plan: true,
    planStatus: true,
    trialEndsAt: true,
    currentPeriodEnd: true,
    planPaidAt: true,
  };

  function setUp(workspace: Record<string, unknown>) {
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: "media-1",
      baseCaption: "Waves",
      perPlatformOverrides: null,
      publishMetadata: null,
    });
    db.workspaceFindUnique.mockResolvedValue(workspace);
    db.mediaItemFindUnique.mockResolvedValue({ id: "media-1", baseCaption: "Waves", deletedAt: null });
    db.connectionFindMany.mockResolvedValue([
      { id: "conn-x", platform: "x" },
      { id: "conn-linkedin", platform: "linkedin" },
    ]);
    stubResults(["x", "linkedin"]);
    failPendingMock.mockResolvedValue({ failedCount: 2, unconfirmedCount: 0, status: "failed" });
  }

  function publish(step: FakeStep) {
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "Waves", perPlatformOverrides: null },
      },
      step,
    });
  }

  function retry(step: FakeStep) {
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x", "linkedin"] } },
      step,
    });
  }

  beforeEach(() => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("publish: reads the plan columns with the footer and pause fields, in the same query", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW, trialEndsAt: new Date(NOW.getTime() + DAY_MS) });
    await publish(fakeStep());
    expect(db.workspaceFindUnique).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: SELECT_WITH_BILLING });
  });

  it("publish: an ended workspace's due job publishes nothing and fails with the plan sentence", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW });
    const step = fakeStep();

    const out = await publish(step);

    expect(step.order).toEqual(["run:fetch-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenCalledTimes(1);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", PLAN_FAILURE);
    expect(getPlatformClientMock).not.toHaveBeenCalled();
    expect(publishCtxs).toEqual([]);
    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(out).toEqual({ error: "Workspace has no active plan" });
    expect(step.outputs["fetch-data"]).toEqual({ paused: true, planEnded: true });
  });

  it("R93-F publish: an ended trial with an operator among the owners runs today's steps", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    db.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: NOW } }]);
    setUp({ ...WORKSPACE, ...BILLING_ROW });
    const step = fakeStep();

    await publish(step);

    expect(db.memberFindMany.mock.calls[0][0].where).toEqual({ workspaceId: "ws-1", role: "owner" });
    expect(step.order).toContain("run:publish-to-x");
    expect(failPendingMock).not.toHaveBeenCalled();
    expect((step.outputs["fetch-data"] as Record<string, unknown>).workspace).toEqual(WORKSPACE);
  });

  it("R93-F retry: an ended plan with an operator among the owners retries as today", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    db.memberFindMany.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: NOW } }]);
    setUp({ ...WORKSPACE, ...BILLING_ROW, plan: "growth", planStatus: "canceled" });
    const step = fakeStep();

    await retry(step);

    expect(step.order).toContain("run:fetch-retry-data");
    expect(step.order).not.toContain("run:mark-failed-workspace-paused");
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it("publish: the pause wins over an ended plan", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW, pausedAt: NOW, pausedReason: "Unpaid invoice." });
    const step = fakeStep();
    await publish(step);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", {
      errorCode: "WORKSPACE_PAUSED",
      errorMessage: "Not published: this workspace was paused.",
    });
    expect(step.outputs["fetch-data"]).toEqual({ paused: true });
  });

  it("publish: a workspace in trial runs today's steps, and its memoized workspace is today's", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW, trialEndsAt: new Date(NOW.getTime() + DAY_MS) });
    const step = fakeStep();

    await publish(step);

    expect(step.order).toEqual([
      "run:fetch-data",
      "run:publish-to-x",
      "run:publish-to-linkedin",
      "run:finalize-job",
      "sendEvent:notify-outcome",
    ]);
    const fetched = step.outputs["fetch-data"] as Record<string, unknown>;
    expect(Object.keys(fetched).sort()).toEqual(
      ["mediaItem", "mediaItems", "resultRecords", "socialConnections", "user", "workspace"].sort(),
    );
    expect(fetched.workspace).toEqual(WORKSPACE);
    expect(failPendingMock).not.toHaveBeenCalled();
  });

  it("retry: an ended workspace retries nothing and fails only the re-queued platforms with the plan sentence", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW, plan: "growth", planStatus: "canceled" });
    const step = fakeStep();

    const out = await retry(step);

    expect(db.workspaceFindUnique).toHaveBeenCalledWith({ where: { id: "ws-1" }, select: SELECT_WITH_BILLING });
    expect(step.order).toEqual(["run:fetch-retry-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenCalledWith("job-1", PLAN_FAILURE, { platforms: ["x", "linkedin"] });
    expect(publishCtxs).toEqual([]);
    expect(step.sendEvent).not.toHaveBeenCalled();
    expect(out).toEqual({ postJobId: "job-1", error: "Workspace has no active plan" });
    expect(step.outputs["fetch-retry-data"]).toEqual({ paused: true, planEnded: true });
  });

  it("retry: an active plan runs today's steps, and its memoized workspace is today's", async () => {
    setUp({ ...WORKSPACE, ...BILLING_ROW, plan: "growth", planStatus: "active" });
    const step = fakeStep();

    await retry(step);

    expect(step.order).toEqual([
      "run:fetch-retry-data",
      "run:retry-x",
      "run:retry-linkedin",
      "run:finalize-retry",
      "sendEvent:notify-outcome",
    ]);
    const fetched = step.outputs["fetch-retry-data"] as Record<string, unknown>;
    expect(fetched.workspace).toEqual(WORKSPACE);
  });
});

describe("publish functions - a post without a file (text only)", () => {
  const TEXT_JOB = {
    id: "job-1",
    workspaceId: WORKSPACE.id,
    mediaItemId: null,
    baseCaption: "Lessons cancelled today",
    perPlatformOverrides: null,
    publishMetadata: null,
    _count: { media: 0 },
  };
  const GOOGLE_OFFER = {
    postType: "offer",
    button: { type: "CALL" },
    offer: { title: "Half price", startDate: "2026-12-01", endDate: "2026-12-07" },
  };
  const TEXT_PLATFORMS: Platform[] = ["facebook_page", "x", "linkedin", "google_business_profile"];

  type RunOut = { status: string; results: Array<{ platform: Platform; status: string; error?: string }> };

  let textCtxs: Array<Record<string, unknown>>;
  let videoCalls: number;

  beforeEach(() => {
    textCtxs = [];
    videoCalls = 0;
    // Only the four text platforms' clients have publishText.
    getPlatformClientMock.mockImplementation((platform: Platform) => {
      const client: Record<string, unknown> = {
        publishVideo: vi.fn(async (ctx: PublishContext) => {
          videoCalls++;
          publishCtxs.push(ctx);
          return { externalPostId: `ext-${ctx.socialConnection.platform}` };
        }),
      };
      if (TEXT_PLATFORMS.includes(platform)) {
        client.publishText = vi.fn(async (ctx: Record<string, unknown>) => {
          textCtxs.push(ctx);
          return { externalPostId: `text-${platform}` };
        });
      }
      return client;
    });
  });

  function writesFor(resultId: string): Array<Record<string, unknown>> {
    return db.resultUpdate.mock.calls
      .map((c) => c[0] as { where: { id: string }; data: Record<string, unknown> })
      .filter((c) => c.where.id === resultId)
      .map((c) => c.data);
  }

  function publishText(platforms: Platform[], step: FakeStep, data: Record<string, unknown> = {}) {
    db.postJobFindUnique.mockResolvedValue(TEXT_JOB);
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: {
          postJobId: "job-1",
          userId: "user-1",
          mediaItemId: null,
          baseCaption: "Lessons cancelled today",
          perPlatformOverrides: null,
          ...data,
        },
      },
      step,
    }) as Promise<RunOut>;
  }

  it("calls publishText for each target, never loads a file, and runs the usual steps", async () => {
    const step = fakeStep();

    const out = await publishText(["x", "linkedin"], step);

    expect(db.mediaItemFindUnique).not.toHaveBeenCalled();
    expect(videoCalls).toBe(0);
    expect(step.order).toEqual([
      "run:fetch-data",
      "run:publish-to-x",
      "run:publish-to-linkedin",
      "run:finalize-job",
      "sendEvent:notify-outcome",
    ]);
    expect(step.outputs["fetch-data"]).toMatchObject({ mediaItem: null, mediaItems: [] });
    expect(textCtxs).toHaveLength(2);
    for (const ctx of textCtxs) {
      expect(ctx).not.toHaveProperty("mediaItem");
      expect(ctx).not.toHaveProperty("mediaItems");
      expect(ctx.baseCaption).toBe("Lessons cancelled today");
    }
    // The same footer as any post, built per platform.
    expect(textCtxs[0].caption).toBe(buildCaptionWithFooter("Lessons cancelled today", WORKSPACE, "x"));
    expect(writesFor("result-x")).toEqual([expect.objectContaining({ status: "success", externalPostId: "text-x" })]);
    expect(out.results).toEqual([
      { platform: "x", status: "success" },
      { platform: "linkedin", status: "success" },
    ]);
  });

  it("hands the Google options to publishText", async () => {
    await publishText(["google_business_profile"], fakeStep(), { googleMetadata: GOOGLE_OFFER });
    expect(textCtxs[0].googleBusinessProfileMetadata).toEqual(GOOGLE_OFFER);
  });

  it("applies the X monthly limit to a text post", async () => {
    const notifyOwners = vi.fn().mockResolvedValue(undefined);
    checkXLimitMock.mockResolvedValue({ errorCode: "X_MONTHLY_LIMIT", errorMessage: "Limit.", notifyOwners });
    const out = await publishText(["x"], fakeStep());
    expect(textCtxs).toEqual([]);
    expect(out.results).toEqual([{ platform: "x", status: "failed", error: "Limit." }]);
  });

  it("a target whose client has no publishText fails only that platform, with the sentence", async () => {
    const out = await publishText(["instagram", "x"], fakeStep());

    expect(videoCalls).toBe(0);
    expect(writesFor("result-instagram")).toEqual([
      expect.objectContaining({
        status: "failed",
        errorCode: "PLATFORM_NEEDS_MEDIA",
        errorMessage: "Instagram needs a photo or video.",
      }),
    ]);
    expect(out.results).toEqual([
      { platform: "instagram", status: "failed", error: "Instagram needs a photo or video." },
      { platform: "x", status: "success" },
    ]);
  });

  it("a post with a file runs the same steps, with the same output, and never calls publishText", async () => {
    const media = { id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null, mimeType: "image/jpeg" };
    db.postJobFindUnique.mockResolvedValue({ ...TEXT_JOB, mediaItemId: "media-1" });
    db.mediaItemFindUnique.mockResolvedValue(media);
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
    const step = fakeStep();

    await handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: "media-1", baseCaption: "c", perPlatformOverrides: null },
      },
      step,
    });

    expect(db.mediaItemFindUnique).toHaveBeenCalledWith({ where: { id: "media-1" } });
    expect(step.order).toEqual(["run:fetch-data", "run:publish-to-x", "run:finalize-job", "sendEvent:notify-outcome"]);
    expect(step.outputs["fetch-data"]).toEqual({
      user: { id: "user-1" },
      workspace: WORKSPACE,
      mediaItem: media,
      mediaItems: [{ ...media, baseCaption: "", perPlatformOverrides: null }],
      socialConnections: [{ id: "conn-x", platform: "x" }],
      resultRecords: [{ id: "result-x", platform: "x", socialConnectionId: "conn-x" }],
    });
    expect(step.outputs["publish-to-x"]).toEqual({ platform: "x", status: "success" });
    expect(textCtxs).toEqual([]);
    expect(ctxFor("x").mediaItem).toEqual(media);
  });

  it("a retry of a post with a file keeps its steps and output", async () => {
    const media = { id: "media-1", baseCaption: "c", perPlatformOverrides: null, deletedAt: null, mimeType: "image/jpeg" };
    db.postJobFindUnique.mockResolvedValue({ ...TEXT_JOB, mediaItemId: "media-1" });
    db.mediaItemFindUnique.mockResolvedValue(media);
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
    const step = fakeStep();

    await handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
      step,
    });

    expect(db.mediaItemFindUnique).toHaveBeenCalledWith({ where: { id: "media-1" } });
    expect(step.order).toEqual(["run:fetch-retry-data", "run:retry-x", "run:finalize-retry", "sendEvent:notify-outcome"]);
    expect(Object.keys(step.outputs["fetch-retry-data"] as object)).toEqual([
      "user",
      "workspace",
      "mediaItem",
      "mediaItems",
      "photoUnavailable",
      "connections",
      "resultRecords",
      "publishMetadata",
      "captionSource",
    ]);
    expect(textCtxs).toEqual([]);
  });

  function retryText(platforms: Platform[], step: FakeStep, publishMetadata: unknown = null) {
    db.postJobFindUnique.mockResolvedValue({ ...TEXT_JOB, publishMetadata });
    db.connectionFindMany.mockResolvedValue(platforms.map((p) => ({ id: `conn-${p}`, platform: p })));
    stubResults(platforms);
    return handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms } },
      step,
    }) as Promise<RunOut>;
  }

  it("a retried text post stays a text post, with its Google options", async () => {
    const step = fakeStep();

    const out = await retryText(["google_business_profile"], step, { googleBusinessProfile: GOOGLE_OFFER });

    expect(db.mediaItemFindUnique).not.toHaveBeenCalled();
    expect(videoCalls).toBe(0);
    expect(step.order).toEqual([
      "run:fetch-retry-data",
      "run:retry-google_business_profile",
      "run:finalize-retry",
      "sendEvent:notify-outcome",
    ]);
    expect(textCtxs).toHaveLength(1);
    expect(textCtxs[0]).toMatchObject({
      baseCaption: "Lessons cancelled today",
      caption: buildCaptionWithFooter("Lessons cancelled today", WORKSPACE, "google_business_profile"),
      googleBusinessProfileMetadata: GOOGLE_OFFER,
    });
    expect(textCtxs[0]).not.toHaveProperty("mediaItem");
    expect(out.results).toEqual([{ platform: "google_business_profile", status: "success" }]);
  });

  it("a retried text post on a platform without publishText fails only that platform", async () => {
    const out = await retryText(["pinterest", "facebook_page"], fakeStep());
    expect(out.results).toEqual([
      { platform: "pinterest", status: "failed", error: "Pinterest needs a photo or video." },
      { platform: "facebook_page", status: "success" },
    ]);
  });
});

// Fix round 1: a text post meets the same blocked path as any post, after the
// rebase onto plans and trials.
describe("publish functions - a post without a file in a blocked workspace", () => {
  const NOW = new Date("2026-12-10T12:00:00Z");
  const DAY_MS = 24 * 60 * 60 * 1000;
  const ENDED = {
    pausedAt: null,
    pausedReason: null,
    billingExempt: false,
    plan: null,
    planStatus: null,
    trialEndsAt: new Date(NOW.getTime() - DAY_MS),
    currentPeriodEnd: null,
  };
  const PAUSED_FAILURE = { errorCode: "WORKSPACE_PAUSED", errorMessage: "Not published: this workspace was paused." };
  const PLAN_FAILURE = { errorCode: "PLAN_ENDED", errorMessage: "Not published: this workspace has no active plan." };

  let textCalls: number;

  function setUp(workspace: Record<string, unknown>) {
    textCalls = 0;
    db.postJobFindUnique.mockResolvedValue({
      id: "job-1",
      workspaceId: WORKSPACE.id,
      mediaItemId: null,
      baseCaption: "Wind is onshore",
      perPlatformOverrides: null,
      publishMetadata: null,
      _count: { media: 0 },
    });
    db.workspaceFindUnique.mockResolvedValue(workspace);
    db.connectionFindMany.mockResolvedValue([{ id: "conn-x", platform: "x" }]);
    stubResults(["x"]);
    failPendingMock.mockResolvedValue({ failedCount: 1, unconfirmedCount: 0, status: "failed" });
    getPlatformClientMock.mockImplementation(() => ({
      publishVideo: vi.fn(),
      publishText: vi.fn(async () => {
        textCalls++;
        return { externalPostId: "t" };
      }),
    }));
  }

  const publish = (step: FakeStep) =>
    handlerOf(publishToAllPlatforms)({
      event: {
        name: "post/publish.requested",
        data: { postJobId: "job-1", userId: "user-1", mediaItemId: null, baseCaption: "Wind is onshore", perPlatformOverrides: null },
      },
      step,
    });
  const retry = (step: FakeStep) =>
    handlerOf(retryPlatforms)({
      event: { name: "post/retry.requested", data: { postJobId: "job-1", userId: "user-1", platforms: ["x"] } },
      step,
    });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("paused: publish and retry send nothing and fail with the pause sentence", async () => {
    setUp({ ...WORKSPACE, pausedAt: NOW, pausedReason: "Unpaid invoice." });
    const publishStep = fakeStep();
    expect(await publish(publishStep)).toEqual({ error: "Workspace paused" });
    expect(publishStep.order).toEqual(["run:fetch-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenLastCalledWith("job-1", PAUSED_FAILURE);

    const retryStep = fakeStep();
    await retry(retryStep);
    expect(retryStep.order).toEqual(["run:fetch-retry-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenLastCalledWith("job-1", PAUSED_FAILURE, { platforms: ["x"] });
    expect(textCalls).toBe(0);
    expect(db.mediaItemFindUnique).not.toHaveBeenCalled();
  });

  it("plan ended: publish and retry send nothing and fail with the plan sentence", async () => {
    vi.stubEnv("BILLING_ENABLED", "true");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    setUp({ ...WORKSPACE, ...ENDED });

    const publishStep = fakeStep();
    expect(await publish(publishStep)).toEqual({ error: "Workspace has no active plan" });
    expect(publishStep.outputs["fetch-data"]).toEqual({ paused: true, planEnded: true });
    expect(failPendingMock).toHaveBeenLastCalledWith("job-1", PLAN_FAILURE);

    const retryStep = fakeStep();
    await retry(retryStep);
    expect(retryStep.order).toEqual(["run:fetch-retry-data", "run:mark-failed-workspace-paused"]);
    expect(failPendingMock).toHaveBeenLastCalledWith("job-1", PLAN_FAILURE, { platforms: ["x"] });
    expect(textCalls).toBe(0);
  });
});
