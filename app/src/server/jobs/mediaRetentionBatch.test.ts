import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 2026-11-01 scale audit (jobs, media retention): the sweep is now hourly and
// batched. `sweepExpiredMediaBatch` is one keyset-paged batch of at most 200
// candidates; the per-item transaction (FOR UPDATE, eligibility re-check,
// deletedAt write, deleteBlobUnlessShared) is the one the daily sweep always
// ran, so its blob-deletion cases moved here from mediaRetentionSweep.test.ts.
// vi.mock is hoisted above the imports: no database and no Vercel Blob is reached.
const db = vi.hoisted(() => ({
  findMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  count: vi.fn(),
  postJobCount: vi.fn(),
  postJobMediaCount: vi.fn(),
  postJobMediaFindFirst: vi.fn(),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  updateMany: vi.fn(),
  transaction: vi.fn(),
  framesDeleteMany: vi.fn(),
}));
const { delMock } = vi.hoisted(() => ({ delMock: vi.fn() }));

vi.mock("@/lib/db", () => ({
  prisma: {
    mediaItem: { findMany: db.findMany, updateMany: db.updateMany },
    postJobMedia: { findFirst: db.postJobMediaFindFirst },
    $transaction: db.transaction,
    $queryRaw: db.queryRaw,
  },
}));
vi.mock("@vercel/blob", () => ({ del: delMock }));

import {
  LEFTOVER_CLIENT_DATA_DAYS,
  RETENTION_BATCH_BUDGET_MS,
  RETENTION_BATCH_SIZE,
  RETENTION_MAX_BATCHES_PER_RUN,
  sweepExpiredMediaBatch,
  type RetentionCursor,
} from "./mediaRetentionBatch";
import { RETENTION_DAYS } from "./mediaRetention";

const STALE = new Date("2025-01-01T00:00:00Z");

/**
 * R20: the posts that count as "posted" for retention, as the sweep's queries
 * write them: anything but a cancelled post auto-fill booked.
 */
const POSTED = { OR: [{ autoFillRunId: null }, { status: { not: "cancelled" } }] };

/** Whether a post row matches a where of the shapes above (OR, equality, `not`): the database's answer. */
function postMatches(post: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (key === "OR") return (condition as Record<string, unknown>[]).some((branch) => postMatches(post, branch));
    if (condition !== null && typeof condition === "object" && "not" in condition) {
      return post[key] !== (condition as { not: unknown }).not;
    }
    return post[key] === condition;
  });
}
const NOW = new Date("2026-11-02T10:15:00.000Z");
const CUTOFF = new Date(NOW.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
const BLOB_URL = "https://example.public.blob.vercel-storage.com/a.mp4";

/** `count` candidate rows, ascending by (createdAt, id) like the query's orderBy. */
function rows(count: number, from = 0) {
  return Array.from({ length: count }, (_, i) => ({
    id: `media-${String(from + i).padStart(4, "0")}`,
    createdAt: new Date(STALE.getTime() + (from + i) * 1000),
  }));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

beforeEach(() => {
  // Hermetic: the shared-blob guard rewrites Vercel Blob hosts to the own store.
  vi.stubEnv("BLOB_READ_WRITE_TOKEN", "");
  vi.stubEnv("BLOB_STORE_ID", "");
  for (const mock of Object.values(db)) mock.mockReset();
  delMock.mockReset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});

  db.findMany.mockResolvedValue(rows(1));
  db.findUnique.mockResolvedValue({
    storageLocation: BLOB_URL,
    deletedAt: null,
    lastUsedAt: STALE,
    createdAt: STALE,
    _count: { postJobs: 1 },
  });
  db.postJobCount.mockResolvedValue(0);
  // 07a: by default no post uses the item as one of several photos.
  db.postJobMediaCount.mockResolvedValue(0);
  // 07a: by default no post has several photos, so the photo pass never runs.
  db.postJobMediaFindFirst.mockResolvedValue(null);
  db.count.mockResolvedValue(0);
  // R3-pages L3: by default no deleted client file still carries its details.
  db.queryRaw.mockResolvedValue([]);
  db.updateMany.mockResolvedValue({ count: 1 });
  db.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
    callback({
      $executeRaw: db.executeRaw,
      postJob: { count: db.postJobCount },
      postJobMedia: { count: db.postJobMediaCount },
      mediaItem: { findUnique: db.findUnique, update: db.update, count: db.count },
      mediaVideoFrames: { deleteMany: db.framesDeleteMany },
    }),
  );
});

describe("batch constants", () => {
  it("pins the batch size, the batches per run and the in-step budget", () => {
    expect(RETENTION_BATCH_SIZE).toBe(200);
    expect(RETENTION_MAX_BATCHES_PER_RUN).toBe(15);
    expect(RETENTION_BATCH_BUDGET_MS).toBe(150_000);
  });

  it("drains at least twice the reference inflow (about 10,000 a day) in 24 hourly runs", () => {
    expect(RETENTION_BATCH_SIZE * RETENTION_MAX_BATCHES_PER_RUN * 24).toBeGreaterThanOrEqual(20_000);
  });
});

describe("sweepExpiredMediaBatch - the candidate query", () => {
  const STALENESS = {
    OR: [{ lastUsedAt: { lt: CUTOFF } }, { lastUsedAt: null, createdAt: { lt: CUTOFF } }],
  };
  const NON_TERMINAL = { status: { notIn: ["completed", "failed", "cancelled"] } };
  // Today's filter, plus one top-level condition (07a): no unfinished post uses
  // the item as one of several photos. No relation filter sits inside an OR.
  const FIRST_PHOTO_FILTERS = {
    postJobs: { some: POSTED, none: NON_TERMINAL },
    postJobMedia: { none: { postJob: NON_TERMINAL } },
  };

  it("keyset-pages on (createdAt, id) below the cutoff, with today's eligibility filters", async () => {
    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.findMany).toHaveBeenCalledTimes(1);
    expect(db.findMany.mock.calls[0][0]).toEqual({
      where: {
        deletedAt: null,
        createdAt: { lt: CUTOFF },
        ...FIRST_PHOTO_FILTERS,
        AND: [STALENESS],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 200,
      select: { id: true, createdAt: true },
    });
  });

  it("resumes strictly after the cursor with an (createdAt, id) OR condition", async () => {
    const after: RetentionCursor = { createdAt: "2025-01-01T00:03:20.000Z", id: "media-0200" };

    await sweepExpiredMediaBatch({ after, now: NOW });

    const cursorAt = new Date("2025-01-01T00:03:20.000Z");
    expect(db.findMany.mock.calls[0][0]).toEqual({
      where: {
        deletedAt: null,
        createdAt: { lt: CUTOFF },
        ...FIRST_PHOTO_FILTERS,
        AND: [STALENESS],
        OR: [{ createdAt: { gt: cursorAt } }, { createdAt: cursorAt, id: { gt: "media-0200" } }],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 200,
      select: { id: true, createdAt: true },
    });
  });

  it("honours a custom take", async () => {
    await sweepExpiredMediaBatch({ after: null, now: NOW, take: 7 });

    expect(db.findMany.mock.calls[0][0]).toMatchObject({ take: 7 });
  });

  // R20: a cancelled auto-filled post never went out, so it does not make the
  // file "posted"; a cancelled post a person made still does, as before.
  it("asks for a post that counts as posted: a cancelled auto-filled one does not", async () => {
    await sweepExpiredMediaBatch({ after: null, now: NOW });

    const posted = db.findMany.mock.calls[0][0].where.postJobs.some as Record<string, unknown>;
    expect(postMatches({ autoFillRunId: "run-1", status: "cancelled" }, posted)).toBe(false);
    expect(postMatches({ autoFillRunId: null, status: "cancelled" }, posted)).toBe(true);
    expect(postMatches({ autoFillRunId: "run-1", status: "completed" }, posted)).toBe(true);
  });
});

describe("sweepExpiredMediaBatch - exhaustion and the cursor", () => {
  it("a short page (150 of 200) is the last: exhausted, with next set to its last row", async () => {
    const page = rows(150);
    db.findMany.mockResolvedValue(page);

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(result).toEqual({
      candidates: 150,
      swept: 150,
      skipped: 0,
      errors: 0,
      next: { createdAt: page[149].createdAt.toISOString(), id: "media-0149" },
      exhausted: true,
    });
  });

  it("a full page (200 of 200) is not the last: next is the last row and exhausted is false", async () => {
    const page = rows(200);
    db.findMany.mockResolvedValue(page);

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(result).toMatchObject({
      candidates: 200,
      swept: 200,
      exhausted: false,
      next: { createdAt: page[199].createdAt.toISOString(), id: "media-0199" },
    });
  });

  it("an empty page is exhausted and keeps the cursor it was given", async () => {
    db.findMany.mockResolvedValue([]);
    const after: RetentionCursor = { createdAt: "2025-01-01T00:00:00.000Z", id: "media-0001" };

    const first = await sweepExpiredMediaBatch({ after: null, now: NOW });
    const later = await sweepExpiredMediaBatch({ after, now: NOW });

    expect(first).toEqual({ candidates: 0, swept: 0, skipped: 0, errors: 0, next: null, exhausted: true });
    expect(later).toMatchObject({ candidates: 0, next: after, exhausted: true });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it("returns a JSON-safe cursor (ISO string), so it survives step memoization", async () => {
    db.findMany.mockResolvedValue(rows(3));

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
    expect(typeof result.next?.createdAt).toBe("string");
  });

  it("an errored or skipped row still advances the cursor, so it is not selected again in this run", async () => {
    const page = rows(3);
    db.findMany.mockResolvedValue(page);
    db.transaction
      .mockImplementationOnce(async () => "skipped")
      .mockImplementationOnce(async () => {
        throw new Error("blob store down");
      });
    // The third call falls back to the default implementation (a real sweep).

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(result).toMatchObject({ candidates: 3, swept: 1, skipped: 1, errors: 1, exhausted: true });
    expect(result.next).toEqual({ createdAt: page[2].createdAt.toISOString(), id: "media-0002" });
  });
});

describe("sweepExpiredMediaBatch - the in-step time budget", () => {
  it("stops once the clock is past the budget: 2 items processed, next is the 2nd, not exhausted", async () => {
    const page = rows(5);
    db.findMany.mockResolvedValue(page);
    let nowMs = 1_000_000;
    // The 2nd item's soft-delete is the moment the budget runs out.
    db.update.mockImplementation(async () => {
      if (db.update.mock.calls.length === 2) nowMs += RETENTION_BATCH_BUDGET_MS + 1;
    });

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW, clock: () => nowMs });

    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(result).toEqual({
      candidates: 5,
      swept: 2,
      skipped: 0,
      errors: 0,
      next: { createdAt: page[1].createdAt.toISOString(), id: "media-0001" },
      exhausted: false,
    });
  });

  it("uses budgetMs when given, and RETENTION_BATCH_BUDGET_MS by default", async () => {
    db.findMany.mockResolvedValue(rows(5));
    let nowMs = 0;
    db.update.mockImplementation(async () => {
      nowMs += 10;
    });

    const result = await sweepExpiredMediaBatch({
      after: null,
      now: NOW,
      budgetMs: 25,
      clock: () => nowMs,
    });
    // 10 ms per item: still inside 25 ms after item 2 (20), over it after item 3 (30).
    expect(result.swept).toBe(3);

    nowMs = 0;
    db.transaction.mockClear();
    const unbounded = await sweepExpiredMediaBatch({ after: null, now: NOW, clock: () => nowMs });
    expect(unbounded.swept).toBe(5);
  });

  it("always processes at least one item, however small the budget", async () => {
    db.findMany.mockResolvedValue(rows(4));

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW, budgetMs: 0, clock: () => 5 });

    expect(result.swept).toBe(1);
    expect(result.exhausted).toBe(false);
  });

  it("a budget that runs out on the LAST row of a short page is still exhausted", async () => {
    const page = rows(2);
    db.findMany.mockResolvedValue(page);
    let nowMs = 0;
    db.update.mockImplementation(async () => {
      if (db.update.mock.calls.length === 2) nowMs += RETENTION_BATCH_BUDGET_MS + 1;
    });

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW, clock: () => nowMs });

    expect(result).toMatchObject({ candidates: 2, swept: 2, exhausted: true });
  });
});

describe("sweepExpiredMediaBatch - blob deletion (moved from mediaRetentionSweep.test.ts)", () => {
  it("soft-deletes the row and removes the blob when nothing else references the URL", async () => {
    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ candidates: 1, swept: 1, skipped: 0, errors: 0 });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.update).toHaveBeenCalledWith({ where: { id: "media-0000" }, data: { deletedAt: NOW } });
    expect(delMock).toHaveBeenCalledWith(BLOB_URL, { abortSignal: expect.any(AbortSignal) });
  });

  it("locks the row FOR UPDATE inside a 15 s transaction before it re-checks eligibility", async () => {
    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 15000 });
    expect(db.executeRaw).toHaveBeenCalledTimes(2); // the row lock + the blob advisory lock
    expect(db.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.findUnique.mock.invocationCallOrder[0]);
  });

  it("kept_shared: soft-deletes the row but KEEPS the blob when another live MediaItem shares the URL", async () => {
    db.count.mockResolvedValue(1);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ candidates: 1, swept: 1, skipped: 0, errors: 0 });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.count).toHaveBeenCalledWith({
      where: {
        storageLocation: { in: [BLOB_URL] },
        id: { not: "media-0000" },
        deletedAt: null,
      },
    });
    expect(delMock).not.toHaveBeenCalled();
  });

  it("touches neither the row nor the blob when the item is no longer eligible", async () => {
    db.postJobCount.mockResolvedValue(1); // a non-terminal job appeared

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 0, skipped: 1 });
    expect(db.update).not.toHaveBeenCalled();
    expect(delMock).not.toHaveBeenCalled();
  });

  it("skips a row that vanished between the candidate query and the lock", async () => {
    db.findUnique.mockResolvedValue(null);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 0, skipped: 1, errors: 0 });
    expect(delMock).not.toHaveBeenCalled();
  });

  it("counts a failed blob delete as an error and keeps going (the transaction rolls the row back)", async () => {
    db.findMany.mockResolvedValue(rows(2));
    // A throw inside the callback rejects out of $transaction (the real client
    // rolls the soft-delete back), so the item is an error, not a sweep.
    delMock.mockRejectedValueOnce(new Error("blob store down")).mockResolvedValue(undefined);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ candidates: 2, swept: 1, errors: 1 });
  });

  // Weekly auto-fill: a video's stills cascade only on a hard delete, and the
  // sweep only marks the row, so it removes them in the same transaction.
  it("deletes the swept file's stored video stills in the same transaction", async () => {
    const order: string[] = [];
    db.update.mockImplementation(async () => order.push("mark"));
    db.framesDeleteMany.mockImplementation(async () => {
      order.push("stills");
      return { count: 1 };
    });

    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.framesDeleteMany).toHaveBeenCalledWith({ where: { mediaItemId: "media-0000" } });
    expect(order).toEqual(["mark", "stills"]);
  });

  it("keeps the stills of a file it does not sweep", async () => {
    db.postJobCount.mockResolvedValue(1);

    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.framesDeleteMany).not.toHaveBeenCalled();
  });
});

describe("sweepExpiredMediaBatch - a photo of a post with several photos (07a)", () => {
  it("skips a photo that a non-terminal post uses as a later photo", async () => {
    db.findUnique.mockResolvedValue({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: STALE,
      createdAt: STALE,
      _count: { postJobs: 0, postJobMedia: 1 },
    });
    db.postJobMediaCount.mockResolvedValue(1);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 0, skipped: 1 });
    expect(db.postJobMediaCount).toHaveBeenCalledWith({
      where: {
        mediaItemId: "media-0000",
        postJob: { status: { notIn: ["completed", "failed", "cancelled"] } },
      },
    });
    expect(db.update).not.toHaveBeenCalled();
    expect(delMock).not.toHaveBeenCalled();
  });

  it("sweeps a stale photo used only through PostJobMedia once its post is terminal (it was posted)", async () => {
    db.findUnique.mockResolvedValue({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: STALE,
      createdAt: STALE,
      _count: { postJobs: 0, postJobMedia: 1 },
    });

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 1, skipped: 0 });
    expect(db.update).toHaveBeenCalledWith({ where: { id: "media-0000" }, data: { deletedAt: NOW } });
    expect(delMock).toHaveBeenCalled();
  });

  it("still skips a never-posted library upload", async () => {
    db.findUnique.mockResolvedValue({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: null,
      createdAt: STALE,
      _count: { postJobs: 0, postJobMedia: 0 },
    });

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 0, skipped: 1 });
  });
});

// R20: cancelling an auto-filled post gives its file back its never-used
// state, so the sweep keeps it like any upload never posted. A cancelled post
// a person made still counts as a use, as before.
describe("sweepExpiredMediaBatch - a file whose only post was cancelled", () => {
  type CountSelect = {
    select: {
      _count: { select: { postJobs: { where: Record<string, unknown> }; postJobMedia: { where: { postJob: Record<string, unknown> } } } };
    };
  };

  /** The item's row, with its posts counted the way the database counts them for the select it is given. */
  function itemWithPosts(posts: Record<string, unknown>[], photoOf: Record<string, unknown>[] = []) {
    db.findUnique.mockImplementation(async (args: CountSelect) => ({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: STALE,
      createdAt: STALE,
      _count: {
        postJobs: posts.filter((post) => postMatches(post, args.select._count.select.postJobs.where)).length,
        postJobMedia: photoOf.filter((post) => postMatches(post, args.select._count.select.postJobMedia.where.postJob)).length,
      },
    }));
  }

  it("keeps a stale file whose only post is a cancelled auto-filled one", async () => {
    itemWithPosts([{ autoFillRunId: "run-1", status: "cancelled" }]);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 0, skipped: 1 });
    expect(db.update).not.toHaveBeenCalled();
    expect(delMock).not.toHaveBeenCalled();
  });

  // Photo sets 2026-12-26: each photo of a set also has a PostJobMedia row, the first one too.
  it.each([
    ["first", [{ autoFillRunId: "run-1", status: "cancelled" }]],
    ["later", []],
  ])("keeps the %s photo of a cancelled auto-filled set", async (_place, asFile) => {
    itemWithPosts(asFile, [{ autoFillRunId: "run-1", status: "cancelled" }]);

    expect(await sweepExpiredMediaBatch({ after: null, now: NOW })).toMatchObject({ swept: 0, skipped: 1 });
    expect(delMock).not.toHaveBeenCalled();
  });

  it("still removes a stale later photo of a cancelled post a person made", async () => {
    itemWithPosts([], [{ autoFillRunId: null, status: "cancelled" }]);

    expect(await sweepExpiredMediaBatch({ after: null, now: NOW })).toMatchObject({ swept: 1 });
  });

  it("still removes a stale file whose only post is a cancelled one a person made", async () => {
    itemWithPosts([{ autoFillRunId: null, status: "cancelled" }]);

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 1, skipped: 0 });
    expect(db.update).toHaveBeenCalledWith({ where: { id: "media-0000" }, data: { deletedAt: NOW } });
    expect(delMock).toHaveBeenCalled();
  });

  it("removes a stale file an auto-filled post did go out with", async () => {
    itemWithPosts([{ autoFillRunId: "run-1", status: "completed" }]);

    expect(await sweepExpiredMediaBatch({ after: null, now: NOW })).toMatchObject({ swept: 1 });
  });
});

// 07a review round: photos used only as a second or later photo have no
// PostJob.mediaItemId reference, so the first-photo query never selects them.
// A separate pass with its own cursor sweeps them, after the first pass runs out,
// and only when the PostJobMedia table has any row at all.
describe("sweepExpiredMediaBatch - the later-photo pass (07a)", () => {
  const NON_TERMINAL = { status: { notIn: ["completed", "failed", "cancelled"] } };
  const STALENESS = {
    OR: [{ lastUsedAt: { lt: CUTOFF } }, { lastUsedAt: null, createdAt: { lt: CUTOFF } }],
  };
  const START: RetentionCursor = { pass: "photos", createdAt: null, id: null };

  it("when the first pass runs out and no post has several photos, the run ends after one existence check", async () => {
    db.findMany.mockResolvedValue(rows(3));

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(result).toMatchObject({ candidates: 3, exhausted: true });
    expect(db.postJobMediaFindFirst).toHaveBeenCalledTimes(1);
    expect(db.postJobMediaFindFirst).toHaveBeenCalledWith({ select: { id: true } });
    expect(db.findMany).toHaveBeenCalledTimes(1);
  });

  it("a full first-pass page makes no existence check", async () => {
    db.findMany.mockResolvedValue(rows(200));

    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.postJobMediaFindFirst).not.toHaveBeenCalled();
  });

  it("when the first pass runs out and the table has rows, it hands back the start of the photo pass", async () => {
    db.findMany.mockResolvedValue(rows(3));
    db.postJobMediaFindFirst.mockResolvedValue({ id: "pjm-1" });

    const result = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(result).toMatchObject({ candidates: 3, swept: 3, exhausted: false, next: START });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("the photo pass selects items used only through PostJobMedia, with no unfinished post, by the same age rule", async () => {
    db.findMany.mockResolvedValue([]);

    const result = await sweepExpiredMediaBatch({ after: START, now: NOW });

    expect(db.findMany.mock.calls[0][0]).toEqual({
      where: {
        deletedAt: null,
        createdAt: { lt: CUTOFF },
        postJobMedia: { some: { postJob: POSTED }, none: { postJob: NON_TERMINAL } },
        // R20: no post that counts as posted refers to it as its file (the first pass takes those).
        postJobs: { none: POSTED },
        AND: [STALENESS],
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 200,
      select: { id: true, createdAt: true },
    });
    // The photo pass is the last: no further existence check.
    expect(result).toMatchObject({ candidates: 0, exhausted: true, next: START });
    expect(db.postJobMediaFindFirst).not.toHaveBeenCalled();
  });

  it("the photo pass pages on its own cursor and sweeps through the same per-item transaction", async () => {
    const page = rows(200, 400);
    db.findMany.mockResolvedValue(page);
    db.findUnique.mockResolvedValue({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: STALE,
      createdAt: STALE,
      _count: { postJobs: 0, postJobMedia: 1 },
    });
    const after: RetentionCursor = { pass: "photos", createdAt: "2025-01-01T00:03:20.000Z", id: "media-0200" };

    const result = await sweepExpiredMediaBatch({ after, now: NOW });

    const cursorAt = new Date("2025-01-01T00:03:20.000Z");
    expect(db.findMany.mock.calls[0][0].where.OR).toEqual([
      { createdAt: { gt: cursorAt } },
      { createdAt: cursorAt, id: { gt: "media-0200" } },
    ]);
    expect(result).toMatchObject({
      candidates: 200,
      swept: 200,
      exhausted: false,
      next: { pass: "photos", createdAt: page[199].createdAt.toISOString(), id: "media-0599" },
    });
  });

  it("the photo pass keeps the batch's time budget", async () => {
    db.findMany.mockResolvedValue(rows(5));
    let nowMs = 1_000_000;
    db.update.mockImplementation(async () => {
      nowMs += RETENTION_BATCH_BUDGET_MS + 1;
    });

    const result = await sweepExpiredMediaBatch({ after: START, now: NOW, clock: () => nowMs });

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ swept: 1, exhausted: false, next: { pass: "photos", id: "media-0000" } });
  });
});

// G4 (R2-pages M1): the sweep clears a client's name, note and file name when
// it marks their file deleted.
describe("sweepExpiredMediaBatch - a file a client sent", () => {
  it("clears the sender's name, note and file name with the soft delete", async () => {
    db.findUnique.mockResolvedValue({
      storageLocation: BLOB_URL,
      deletedAt: null,
      lastUsedAt: STALE,
      createdAt: STALE,
      originalFilename: "Maria at the pier.mov",
      metadata: { source: "upload_link", linkId: "link-1", senderName: "Maria", note: "Thanks" },
      _count: { postJobs: 1 },
    });

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 1 });
    expect(db.findUnique.mock.calls[0][0].select).toMatchObject({ metadata: true, originalFilename: true });
    expect(db.update).toHaveBeenCalledWith({
      where: { id: "media-0000" },
      data: {
        deletedAt: NOW,
        originalFilename: "deleted-file.mov",
        metadata: { source: "upload_link", linkId: "link-1" },
      },
    });
  });
});

// R3-pages L3: a client file marked deleted by the code that ran before the
// helper existed, after the backfill migration ran, still holds the client's
// name, note and file name. The run's first batch clears them with the same
// helper, so that gap closes itself.
describe("sweepExpiredMediaBatch - clearing a deleted client file's leftover details", () => {
  const DELETED_AT = new Date(NOW.getTime() - 60 * 60 * 1000);
  const leftover = {
    id: "media-left",
    originalFilename: "Maria Lopez pier.JPG",
    metadata: { source: "upload_link", linkId: "link-1", senderName: "Maria", note: "Call me" },
    deletedAt: DELETED_AT,
  };

  it("the run's first batch clears them with the delete helper, keeping the row's delete time", async () => {
    db.queryRaw.mockResolvedValue([leftover]);

    await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(db.queryRaw).toHaveBeenCalledTimes(1);
    expect(db.updateMany).toHaveBeenCalledWith({
      where: { id: "media-left", deletedAt: { not: null } },
      data: {
        deletedAt: DELETED_AT,
        originalFilename: "deleted-file.jpg",
        metadata: { source: "upload_link", linkId: "link-1" },
      },
    });
  });

  it("asks only for recently deleted upload link rows that still differ, at most one batch", async () => {
    await sweepExpiredMediaBatch({ after: null, now: NOW });

    const [strings, ...values] = db.queryRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    const sql = strings.join("?").replace(/\s+/g, " ");
    expect(sql).toContain(`"deletedAt" > ?`);
    expect(sql).toContain(`"metadata"->>'source' = 'upload_link'`);
    expect(sql).toContain(`("metadata" -> 'senderName') IS NOT NULL`);
    expect(sql).toContain(`("metadata" -> 'note') IS NOT NULL`);
    expect(sql).toMatch(/LIMIT \?$/);
    // The name the helper writes: "deleted-file" and an optional lower-case extension.
    expect(sql).toContain(String.raw`"originalFilename" !~ '^deleted-file(\.[a-z0-9]{1,10})?$'`);
    expect(values).toEqual([new Date(NOW.getTime() - LEFTOVER_CLIENT_DATA_DAYS * 24 * 60 * 60 * 1000), RETENTION_BATCH_SIZE]);
  });

  it("later batches and the photo pass do not ask again", async () => {
    await sweepExpiredMediaBatch({ after: { createdAt: STALE.toISOString(), id: "media-0000" }, now: NOW });
    await sweepExpiredMediaBatch({ after: { pass: "photos", createdAt: null, id: null }, now: NOW });
    expect(db.queryRaw).not.toHaveBeenCalled();
  });

  it("a failure there is logged and the sweep goes on", async () => {
    db.queryRaw.mockRejectedValue(new Error("db down"));

    const summary = await sweepExpiredMediaBatch({ after: null, now: NOW });

    expect(summary).toMatchObject({ swept: 1 });
  });

  it("an already-cleared row that the query returns is not written", async () => {
    db.queryRaw.mockResolvedValue([
      { id: "media-done", originalFilename: "deleted-file.jpg", metadata: { source: "upload_link", linkId: "l" }, deletedAt: DELETED_AT },
    ]);
    await sweepExpiredMediaBatch({ after: null, now: NOW });
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});
