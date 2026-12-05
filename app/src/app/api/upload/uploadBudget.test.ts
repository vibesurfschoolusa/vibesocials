import { beforeEach, describe, expect, it, vi } from "vitest";

const { upsertMock, updateMock, updateManyMock, memberFindManyMock, workspaceFindUniqueMock } = vi.hoisted(() => ({
  upsertMock: vi.fn(),
  updateMock: vi.fn(),
  updateManyMock: vi.fn(),
  memberFindManyMock: vi.fn(),
  workspaceFindUniqueMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    rateLimitEntry: { upsert: upsertMock, update: updateMock, updateMany: updateManyMock },
    workspaceMember: { findMany: memberFindManyMock },
    workspace: { findUnique: workspaceFindUniqueMock },
  },
}));

import {
  UPLOAD_BYTES_PER_DAY,
  UPLOAD_EMPTY_MESSAGE,
  UPLOAD_SIZE_MISSING_MESSAGE,
  UPLOAD_TOO_LARGE_MESSAGE,
  UNCONFIRMED_UPLOAD_BYTES_PER_DAY,
  consumeUploadDayBytes,
  declaredUploadSize,
  releaseUploadDayBytes,
  linkTakesFiles,
  unconfirmedRuleFor,
  uploadDayAllowance,
  STORAGE_MEASUREMENT_MAX_AGE_MS,
  UPLOAD_COUNTER_KEEP_AFTER_DAY_MS,
} from "./uploadBudget";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 14, 15, 0, 0);
const BUCKET = Math.floor(NOW / DAY_MS);
const KEY = `user-1:upload/bytes-day:${BUCKET}`;
const MB = 1024 * 1024;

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
  const decrement = async ({ where, data }: { where: { key: string; count?: { gte?: number } }; data: { count: { decrement: number } } }) => {
    const current = rows.get(where.key) ?? 0;
    if (where.count?.gte !== undefined && current < where.count.gte) return { count: 0 };
    rows.set(where.key, current - data.count.decrement);
    return { key: where.key, count: current - data.count.decrement };
  };
  updateMock.mockImplementation(decrement);
  updateManyMock.mockImplementation(decrement);
  return rows;
}

beforeEach(() => {
  upsertMock.mockReset();
  updateMock.mockReset();
  updateManyMock.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("declaredUploadSize", () => {
  it("reads the size the page sent with the token request", () => {
    expect(declaredUploadSize(JSON.stringify({ size: 2 * MB }))).toEqual({ ok: true, size: 2 * MB });
    expect(declaredUploadSize(JSON.stringify({ size: 512 * MB }))).toEqual({ ok: true, size: 512 * MB });
  });

  it("refuses a missing or unreadable size with a plain sentence", () => {
    for (const payload of [null, undefined, "", "not json", "{}", JSON.stringify({ size: "2" }), JSON.stringify({ size: 1.5 }), JSON.stringify({ size: -4 }), "5"]) {
      expect(declaredUploadSize(payload), String(payload)).toEqual({ ok: false, error: UPLOAD_SIZE_MISSING_MESSAGE, reason: "out-of-date" });
    }
  });

  it("refuses an empty file and one over 512 MB", () => {
    expect(declaredUploadSize(JSON.stringify({ size: 0 }))).toEqual({ ok: false, error: UPLOAD_EMPTY_MESSAGE, reason: "empty" });
    expect(declaredUploadSize(JSON.stringify({ size: 512 * MB + 1 }))).toEqual({ ok: false, error: UPLOAD_TOO_LARGE_MESSAGE, reason: "too-large" });
  });
});

describe("consumeUploadDayBytes", () => {
  it("is 20 GB a day", () => {
    expect(UPLOAD_BYTES_PER_DAY).toBe(20 * 1024 * 1024 * 1024);
  });

  it("counts in kilobytes under one key per person and UTC day, the row kept while a measurement of its day may be used", async () => {
    countingStore();
    await expect(consumeUploadDayBytes("user-1", 5000, NOW)).resolves.toEqual({ allowed: true });
    // R106-L fix round 2: the stored total is the sweep's measurement plus the
    // counters since its day, and a measurement is used for 48 hours, so a
    // row outlives its day by that; the day itself still ends at midnight UTC.
    const keptUntil = new Date((BUCKET + 1) * DAY_MS + UPLOAD_COUNTER_KEEP_AFTER_DAY_MS);
    expect(upsertMock).toHaveBeenCalledWith({
      where: { key: KEY },
      create: { key: KEY, count: 5, expiresAt: keptUntil },
      update: { count: { increment: 5 }, expiresAt: keptUntil },
    });
  });

  it("a row is kept after its day for as long as a measurement taken that day may be used (48 hours)", () => {
    expect(UPLOAD_COUNTER_KEEP_AFTER_DAY_MS).toBe(STORAGE_MEASUREMENT_MAX_AGE_MS);
    expect(STORAGE_MEASUREMENT_MAX_AGE_MS).toBe(2 * DAY_MS);
  });

  it("refuses the file that would go over the day and gives its share back, so a smaller one still fits", async () => {
    const rows = countingStore();
    rows.set(KEY, UPLOAD_BYTES_PER_DAY / 1024 - 1024);

    const refused = await consumeUploadDayBytes("user-1", 2 * MB, NOW);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterSeconds).toBe(9 * 60 * 60);
    expect(rows.get(KEY)).toBe(UPLOAD_BYTES_PER_DAY / 1024 - 1024);

    await expect(consumeUploadDayBytes("user-1", MB, NOW)).resolves.toEqual({ allowed: true });
  });

  // R62 pages-a-2 L1: the refusal says what is left, so the sentence can name it.
  it("19.7 GB used plus a 400 MB file: refused, naming the bytes left before it", async () => {
    const rows = countingStore();
    const usedKib = Math.round(19.7 * 1024 * 1024);
    rows.set(KEY, usedKib);
    await expect(consumeUploadDayBytes("user-1", 400 * MB, NOW)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 9 * 60 * 60,
      leftBytes: (UPLOAD_BYTES_PER_DAY / 1024 - usedKib) * 1024,
    });
  });

  it("exactly at 20 GB: refused with nothing left", async () => {
    const rows = countingStore();
    rows.set(KEY, UPLOAD_BYTES_PER_DAY / 1024);
    await expect(consumeUploadDayBytes("user-1", MB, NOW)).resolves.toMatchObject({ allowed: false, leftBytes: 0 });
  });

  it("fails closed when the counter cannot be reached, saying so apart from a used-up day", async () => {
    upsertMock.mockRejectedValue(new Error("db down"));
    await expect(consumeUploadDayBytes("user-1", MB, NOW)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 60,
      unavailable: true,
    });
  });
});

describe("releaseUploadDayBytes", () => {
  it("gives back what a later refusal counted, never below zero, never throwing", async () => {
    const rows = countingStore();
    await consumeUploadDayBytes("user-1", 2 * MB, NOW);
    await releaseUploadDayBytes("user-1", 2 * MB, NOW);
    expect(rows.get(KEY)).toBe(0);

    await releaseUploadDayBytes("user-1", 2 * MB, NOW);
    expect(rows.get(KEY)).toBe(0);

    updateManyMock.mockRejectedValue(new Error("db down"));
    await expect(releaseUploadDayBytes("user-1", MB, NOW)).resolves.toBeUndefined();
  });
});

// R85-A: an unconfirmed throwaway account could park 20 GB a day in the Blob
// store. Fix round 3: while its email is unconfirmed it has 1 GB a day; a
// confirmed account has 20 GB from its first day. R105-B: 250 MB, since the
// whole store holds 1 GB on Vercel Hobby.
describe("uploadDayAllowance and an unconfirmed account's 250 MB", () => {
  const AT = new Date(NOW);
  const OLD = new Date("2026-10-01T00:00:00Z");
  const GB = 1024 * MB;
  const person = (overrides: Record<string, unknown> = {}) => ({
    id: "user-1",
    email: "ana@example.com",
    emailVerifiedAt: OLD as Date | null,
    createdAt: OLD,
    ...overrides,
  });

  beforeEach(() => {
    memberFindManyMock.mockReset();
    memberFindManyMock.mockResolvedValue([{ user: { email: "ana@example.com", emailVerifiedAt: null } }]);
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: false });
    vi.unstubAllEnvs();
  });

  it("is 250 MB a day", () => {
    expect(UNCONFIRMED_UPLOAD_BYTES_PER_DAY).toBe(250 * MB);
  });

  it("a confirmed account made on an earlier day keeps 20 GB", async () => {
    await expect(uploadDayAllowance(person(), "ws-1", AT)).resolves.toEqual({
      limitBytes: UPLOAD_BYTES_PER_DAY,
      unconfirmed: false,
    });
  });

  it("an unconfirmed account has 250 MB, made today or earlier", async () => {
    for (const createdAt of [OLD, new Date(NOW - 60 * 60 * 1000)]) {
      await expect(uploadDayAllowance(person({ emailVerifiedAt: null, createdAt }), "ws-1", AT)).resolves.toEqual({
        limitBytes: 250 * MB,
        unconfirmed: true,
      });
    }
  });

  it("a confirmed account made today has the full 20 GB", async () => {
    const firstDay = person({ emailVerifiedAt: AT, createdAt: new Date(NOW - 60 * 60 * 1000) });
    await expect(uploadDayAllowance(firstDay, "ws-1", AT)).resolves.toEqual({
      limitBytes: UPLOAD_BYTES_PER_DAY,
      unconfirmed: false,
    });
  });

  it("in a grandfathered (billing-exempt) workspace a new account keeps 20 GB", async () => {
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: true });
    await expect(uploadDayAllowance(person({ emailVerifiedAt: null }), "ws-1", AT)).resolves.toMatchObject({
      limitBytes: UPLOAD_BYTES_PER_DAY,
    });
  });

  it("in a workspace the operator owns a new account keeps 20 GB", async () => {
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    memberFindManyMock.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);
    await expect(uploadDayAllowance(person({ emailVerifiedAt: null }), "ws-ops", AT)).resolves.toMatchObject({
      limitBytes: UPLOAD_BYTES_PER_DAY,
    });
  });

  it("a workspace that can't be read leaves a new account at 250 MB, never more", async () => {
    memberFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(uploadDayAllowance(person({ emailVerifiedAt: null }), "ws-1", AT)).resolves.toMatchObject({ limitBytes: 250 * MB });
  });

  it("counts against the limit it is given: 1 GB refuses the file that 20 GB lets through", async () => {
    countingStore();
    await expect(consumeUploadDayBytes("user-1", 1000 * MB, NOW, GB)).resolves.toEqual({ allowed: true });
    const refused = await consumeUploadDayBytes("user-1", 100 * MB, NOW, GB);
    expect(refused).toMatchObject({ allowed: false, leftBytes: 24 * MB });
    await expect(consumeUploadDayBytes("user-1", 100 * MB, NOW)).resolves.toEqual({ allowed: true });
  });
});

// R86-A: the one rule for a workspace's unconfirmed owners, shared by the
// signed-in upload day and the client upload link.
describe("unconfirmedRuleFor", () => {
  const AT = new Date(NOW);
  const OLD = new Date("2026-10-01T00:00:00Z");

  beforeEach(() => {
    memberFindManyMock.mockReset();
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: false });
    vi.unstubAllEnvs();
  });

  it("a counted workspace whose owners are all unconfirmed: counted, no confirmed owner", async () => {
    memberFindManyMock.mockResolvedValue([{ user: { email: "a@example.com", emailVerifiedAt: null } }]);
    await expect(unconfirmedRuleFor("ws-1", AT)).resolves.toEqual({ counted: true, confirmedOwner: false });
  });

  it("one confirmed owner is enough", async () => {
    memberFindManyMock.mockResolvedValue([
      { user: { email: "a@example.com", emailVerifiedAt: null } },
      { user: { email: "b@example.com", emailVerifiedAt: OLD } },
    ]);
    await expect(unconfirmedRuleFor("ws-1", AT)).resolves.toEqual({ counted: true, confirmedOwner: true });
  });

  it("an exempt workspace and an operator-owned one are not counted", async () => {
    memberFindManyMock.mockResolvedValue([{ user: { email: "a@example.com", emailVerifiedAt: null } }]);
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: true });
    await expect(unconfirmedRuleFor("ws-1", AT)).resolves.toMatchObject({ counted: false });
    vi.stubEnv("ADMIN_EMAILS", "ops@example.com");
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: false });
    memberFindManyMock.mockResolvedValue([{ user: { email: "ops@example.com", emailVerifiedAt: OLD } }]);
    await expect(unconfirmedRuleFor("ws-ops", AT)).resolves.toMatchObject({ counted: false });
  });

  it("a read that fails throws, for the caller to decide", async () => {
    memberFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(unconfirmedRuleFor("ws-1", AT)).rejects.toThrow("db down");
  });
});

// R86-A fix round 1: the one answer the upload route, the Media panel and the
// /u page give about a client upload link.
describe("linkTakesFiles", () => {
  const AT = new Date(NOW);
  const OLD = new Date("2026-10-01T00:00:00Z");

  beforeEach(() => {
    memberFindManyMock.mockReset();
    workspaceFindUniqueMock.mockReset();
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: false });
    vi.unstubAllEnvs();
  });

  it("no: a counted workspace with no confirmed owner", async () => {
    memberFindManyMock.mockResolvedValue([{ user: { email: "a@example.com", emailVerifiedAt: null } }]);
    await expect(linkTakesFiles("ws-1", AT)).resolves.toBe(false);
  });

  it("yes: one owner confirmed, or a workspace that isn't counted", async () => {
    memberFindManyMock.mockResolvedValue([{ user: { email: "a@example.com", emailVerifiedAt: OLD } }]);
    await expect(linkTakesFiles("ws-1", AT)).resolves.toBe(true);
    memberFindManyMock.mockResolvedValue([{ user: { email: "a@example.com", emailVerifiedAt: null } }]);
    workspaceFindUniqueMock.mockResolvedValue({ billingExempt: true });
    await expect(linkTakesFiles("ws-1", AT)).resolves.toBe(true);
  });

  it("unknown when it can't be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    memberFindManyMock.mockRejectedValue(new Error("db down"));
    await expect(linkTakesFiles("ws-1", AT)).resolves.toBe("unknown");
  });
});
