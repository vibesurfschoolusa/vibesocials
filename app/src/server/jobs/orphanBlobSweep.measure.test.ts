import { beforeEach, describe, expect, it, vi } from "vitest";

// R106-L fix round 2: the store is measured, not estimated. The daily sweep
// already lists every file of its four sources, each with its size; it sums
// them (less the ones it deletes) and records the total only when it listed
// everything. Summing is read-only: what it deletes or keeps never changes.

const h = vi.hoisted(() => ({ record: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@vercel/blob", () => ({ del: vi.fn(), list: vi.fn(), head: vi.fn() }));
vi.mock("@/server/usage/storageCeiling", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/usage/storageCeiling")>()),
  recordStorageMeasurement: h.record,
}));

import { MAX_MEDIA_BYTES } from "@/lib/mediaInput";

import { sweepOrphanBlobs } from "./orphanBlobSweep";

const HOST = "https://store1.public.blob.vercel-storage.com";
const NOW = Date.UTC(2026, 11, 6, 6, 25, 0);
const DAY = 24 * 60 * 60 * 1000;
const OLD = new Date(NOW - 8 * DAY);
const YOUNG = new Date(NOW - 60 * 60 * 1000);

type Listed = { url: string; pathname: string; uploadedAt: Date; size?: number };
const file = (pathname: string, size: number | undefined, uploadedAt = YOUNG): Listed => ({
  url: `${HOST}/${pathname}`,
  pathname,
  uploadedAt,
  ...(size === undefined ? {} : { size }),
});

/** Nothing refers to any file: every old file of a known shape is deleted. */
function emptyDb(referenced: string[] = []) {
  const table = (column: string) => ({
    findMany: vi.fn(async () => referenced.map((value) => ({ [column]: value }))),
    count: vi.fn(async ({ where }: { where: Record<string, { in?: string[] }> }) =>
      referenced.filter((value) => where[column]?.in?.includes(value)).length,
    ),
  });
  return {
    mediaItem: table("storageLocation"),
    postJob: table("coverImageUrl"),
    workspace: table("logoUrl"),
    $transaction: vi.fn(async (work: (tx: unknown) => Promise<unknown>) =>
      work({ $executeRaw: vi.fn(async () => 1), mediaItem: table("storageLocation"), postJob: table("coverImageUrl"), workspace: table("logoUrl") }),
    ),
  };
}

/** One page per source, by prefix. */
function lister(bySource: Record<string, Listed[]>) {
  return vi.fn(async ({ prefix }: { prefix?: string }) => ({ blobs: bySource[prefix ?? "root"] ?? [], hasMore: false }));
}

beforeEach(() => {
  h.record.mockReset();
  h.record.mockResolvedValue(undefined);
});

describe("the sweep measures the store", () => {
  it("records the sum of every listed file's size, less the ones it deleted, and when the listing started", async () => {
    const del = vi.fn(async () => {});
    const result = await sweepOrphanBlobs({
      list: lister({
        "ul/": [file("ul/link-1/0123456789abcdef-a.jpg", 100), file("ul/link-1/fedcba9876543210-b.jpg", 7_000, OLD)],
        root: [file("1731600000000-ab12cd34-cat.png", 2_000)],
        "covers/": [file("covers/ws-1/c.jpg", 300)],
        "logos/": [file("logos/0123456789abcdef0123456789abcdef.png", 40)],
      }),
      del,
      db: emptyDb() as never,
      now: () => NOW,
    });

    expect(result).toMatchObject({ finished: true, deleted: 1 });
    // The old link file nobody registered was deleted: not in the total.
    expect(h.record).toHaveBeenCalledWith({ totalBytes: 100 + 2_000 + 300 + 40, startedAt: new Date(NOW) });
  });

  it("counts a file the list gave no size as the largest an upload may be (MAX_MEDIA_BYTES)", async () => {
    await sweepOrphanBlobs({
      list: lister({ root: [file("1731600000000-ab12cd34-cat.png", undefined)] }),
      del: vi.fn(),
      db: emptyDb() as never,
      now: () => NOW,
    });
    expect(h.record).toHaveBeenCalledWith({ totalBytes: MAX_MEDIA_BYTES, startedAt: new Date(NOW) });
  });

  it("records nothing when the time runs out before every source is listed (yesterday's stays)", async () => {
    let clock = NOW;
    const result = await sweepOrphanBlobs({
      list: vi.fn(async () => {
        clock += 200_000;
        return { blobs: [file("1731600000000-ab12cd34-cat.png", 2_000)], hasMore: false };
      }),
      del: vi.fn(),
      db: emptyDb() as never,
      now: () => clock,
      budgetMs: 120_000,
    });
    expect(result.finished).toBe(false);
    expect(h.record).not.toHaveBeenCalled();
  });

  it("records nothing when listing storage fails", async () => {
    const result = await sweepOrphanBlobs({
      list: vi.fn(async () => {
        throw new Error("blob down");
      }),
      del: vi.fn(),
      db: emptyDb() as never,
      now: () => NOW,
    });
    expect(result.finished).toBe(false);
    expect(h.record).not.toHaveBeenCalled();
  });

  it("a delete that failed leaves the file in the total; its decisions are the same as without measuring", async () => {
    const del = vi.fn(async () => {
      throw new Error("delete failed");
    });
    const result = await sweepOrphanBlobs({
      list: lister({ "ul/": [file("ul/link-1/fedcba9876543210-b.jpg", 7_000, OLD)] }),
      del,
      db: emptyDb() as never,
      now: () => NOW,
    });
    expect(result).toMatchObject({ deleted: 0, failed: 1, finished: true });
    expect(del).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith({ totalBytes: 7_000, startedAt: new Date(NOW) });
  });

  it("a measurement that can't be recorded does not change the sweep's result", async () => {
    h.record.mockRejectedValue(new Error("db down"));
    const result = await sweepOrphanBlobs({
      list: lister({ root: [file("1731600000000-ab12cd34-cat.png", 2_000)] }),
      del: vi.fn(),
      db: emptyDb() as never,
      now: () => NOW,
    });
    expect(result).toMatchObject({ finished: true, deleted: 0 });
  });
});
