import { beforeEach, describe, expect, it, vi } from "vitest";

const { upsertMock, updateMock, updateManyMock } = vi.hoisted(() => ({
  upsertMock: vi.fn(),
  updateMock: vi.fn(),
  updateManyMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: { rateLimitEntry: { upsert: upsertMock, update: updateMock, updateMany: updateManyMock } },
}));

import { UPLOAD_COUNTER_KEEP_AFTER_DAY_MS } from "@/app/api/upload/uploadBudget";
import { UPLOAD_LINK_BYTES_PER_DAY } from "@/lib/uploadLink";

import { consumeUploadLinkDayBytes, releaseUploadLinkReservation } from "./linkBytes";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 14, 15, 0, 0);
const BUCKET = Math.floor(NOW / DAY_MS);

/** A store that really adds up, per key, as the database row does. */
function countingStore() {
  const rows = new Map<string, number>();
  upsertMock.mockImplementation(
    async ({ where, create, update }: { where: { key: string }; create: { count: number }; update: { count: { increment: number } } }) => {
      const count = rows.has(where.key) ? rows.get(where.key)! + update.count.increment : create.count;
      rows.set(where.key, count);
      return { key: where.key, count };
    },
  );
  updateMock.mockImplementation(
    async ({ where, data }: { where: { key: string }; data: { count: { decrement: number } } }) => {
      const count = (rows.get(where.key) ?? 0) - data.count.decrement;
      rows.set(where.key, count);
      return { key: where.key, count };
    },
  );
  return rows;
}

beforeEach(() => {
  upsertMock.mockReset();
  updateMock.mockReset();
  updateManyMock.mockReset();
  updateManyMock.mockResolvedValue({ count: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("consumeUploadLinkDayBytes", () => {
  it("is 20 GB a day", () => {
    expect(UPLOAD_LINK_BYTES_PER_DAY).toBe(20 * 1024 * 1024 * 1024);
  });

  it("counts in kilobytes under one key per link and UTC day, the row kept while a measurement of its day may be used", async () => {
    countingStore();
    await expect(consumeUploadLinkDayBytes("link-1", 5000, NOW)).resolves.toEqual({ allowed: true });

    // R106-L: the service's stored total adds this row to the sweep's
    // measurement while a measurement of its day may be used, as the
    // signed-in counter (uploadBudget.ts); the day itself is the key.
    const keptUntil = new Date((BUCKET + 1) * DAY_MS + UPLOAD_COUNTER_KEEP_AFTER_DAY_MS);
    expect(upsertMock).toHaveBeenCalledWith({
      where: { key: `upload-link:link-1:upload-link/bytes-day:${BUCKET}` },
      create: { key: `upload-link:link-1:upload-link/bytes-day:${BUCKET}`, count: 5, expiresAt: keptUntil },
      update: { count: { increment: 5 }, expiresAt: keptUntil },
    });
  });

  it("the link's day is unchanged: its 20 GB resets at midnight UTC, under the next day's key", async () => {
    const rows = countingStore();
    rows.set(`upload-link:link-1:upload-link/bytes-day:${BUCKET}`, UPLOAD_LINK_BYTES_PER_DAY / 1024);
    const refused = await consumeUploadLinkDayBytes("link-1", 1024, NOW);
    expect(refused).toMatchObject({ allowed: false, retryAfterSeconds: ((BUCKET + 1) * DAY_MS - NOW) / 1000 });
    await expect(consumeUploadLinkDayBytes("link-1", 1024, (BUCKET + 1) * DAY_MS)).resolves.toEqual({ allowed: true });
    expect(rows.get(`upload-link:link-1:upload-link/bytes-day:${BUCKET + 1}`)).toBe(1);
  });

  it("refuses once the day's bytes are used, gives the refused share back, and leaves other links alone", async () => {
    const rows = countingStore();
    const big = 512 * 1024 * 1024;
    // 40 files of 512 MB = 20 GB exactly: all allowed.
    for (let i = 0; i < 40; i += 1) {
      expect((await consumeUploadLinkDayBytes("link-1", big, NOW)).allowed, `file ${i + 1}`).toBe(true);
    }
    const refused = await consumeUploadLinkDayBytes("link-1", 1024, NOW);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(((BUCKET + 1) * DAY_MS - NOW) / 1000);
    expect(rows.get(`upload-link:link-1:upload-link/bytes-day:${BUCKET}`)).toBe(UPLOAD_LINK_BYTES_PER_DAY / 1024);

    expect((await consumeUploadLinkDayBytes("link-2", big, NOW)).allowed).toBe(true);
  });

  it("lets a smaller file through after a large one was refused", async () => {
    countingStore();
    expect((await consumeUploadLinkDayBytes("link-1", UPLOAD_LINK_BYTES_PER_DAY - 1024 * 1024, NOW)).allowed).toBe(true);
    expect((await consumeUploadLinkDayBytes("link-1", 500 * 1024 * 1024, NOW)).allowed).toBe(false);
    expect((await consumeUploadLinkDayBytes("link-1", 1024 * 1024, NOW)).allowed).toBe(true);
  });

  // R62 pages-a-2 L1: the refusal says what is left, so /u can name it.
  it("19.7 GB used plus a 400 MB file: refused, naming the bytes left before it", async () => {
    const rows = countingStore();
    const key = `upload-link:link-1:upload-link/bytes-day:${BUCKET}`;
    const usedKib = Math.round(19.7 * 1024 * 1024);
    rows.set(key, usedKib);
    const refused = await consumeUploadLinkDayBytes("link-1", 400 * 1024 * 1024, NOW);
    expect(refused).toMatchObject({ allowed: false, leftBytes: (UPLOAD_LINK_BYTES_PER_DAY / 1024 - usedKib) * 1024 });
    expect(rows.get(key)).toBe(usedKib);
  });

  it("exactly at 20 GB: refused with nothing left", async () => {
    const rows = countingStore();
    rows.set(`upload-link:link-1:upload-link/bytes-day:${BUCKET}`, UPLOAD_LINK_BYTES_PER_DAY / 1024);
    await expect(consumeUploadLinkDayBytes("link-1", 1024, NOW)).resolves.toMatchObject({ allowed: false, leftBytes: 0 });
  });

  // R39 client-journey L1: a store error is marked, so the route says "couldn't check", not "20 GB used".
  it("fails closed when the store is down, marked unavailable", async () => {
    upsertMock.mockRejectedValue(new Error("db down"));
    await expect(consumeUploadLinkDayBytes("link-1", 10, NOW)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 60,
      unavailable: true,
    });
  });
});

describe("releaseUploadLinkReservation", () => {
  it("takes the file off the link's day count (checkRateLimit's key) and the bytes off its byte count", async () => {
    await releaseUploadLinkReservation("link-1", { file: true, bytes: 5000 }, NOW);

    expect(updateManyMock).toHaveBeenCalledWith({
      where: { key: `upload-link:link-1:upload-link/upload-day:${BUCKET}`, count: { gt: 0 } },
      data: { count: { decrement: 1 } },
    });
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { key: `upload-link:link-1:upload-link/bytes-day:${BUCKET}`, count: { gte: 5 } },
      data: { count: { decrement: 5 } },
    });
  });

  it("leaves a request's counters as they were: consume then release adds up to nothing", async () => {
    const rows = countingStore();
    updateManyMock.mockImplementation(
      async ({ where, data }: { where: { key: string }; data: { count: { decrement: number } } }) => {
        if (!rows.has(where.key)) return { count: 0 };
        rows.set(where.key, rows.get(where.key)! - data.count.decrement);
        return { count: 1 };
      },
    );
    await consumeUploadLinkDayBytes("link-1", 2048, NOW);
    await consumeUploadLinkDayBytes("link-1", 4096, NOW);
    await releaseUploadLinkReservation("link-1", { file: false, bytes: 4096 }, NOW);
    expect(rows.get(`upload-link:link-1:upload-link/bytes-day:${BUCKET}`)).toBe(2);
  });

  it("touches only what it is told to, and never throws", async () => {
    await releaseUploadLinkReservation("link-1", { file: false, bytes: 0 }, NOW);
    expect(updateManyMock).not.toHaveBeenCalled();

    updateManyMock.mockRejectedValue(new Error("db down"));
    await expect(releaseUploadLinkReservation("link-1", { file: true, bytes: 10 }, NOW)).resolves.toBeUndefined();
  });
});
