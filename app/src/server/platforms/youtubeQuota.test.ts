import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  consumeYouTubeUploadSlot,
  DEFAULT_YOUTUBE_DAILY_UPLOAD_LIMIT,
  exhaustYouTubeUploadBudget,
  recordYouTubeUnits,
  YOUTUBE_DAILY_UNITS,
  youtubeDailyUploadLimit,
  youtubeNumbersUnitsSpent,
} from "./youtubeQuota";

// 2026-11-01 scale audit (platform limits): YouTube videos.insert has its own
// 100-calls/day bucket that resets at midnight Pacific. No real database: the
// shared fixed-window store is mocked at prisma.
const { upsertMock, deleteManyMock, findUniqueMock, notifyOperatorMock } = vi.hoisted(() => ({
  upsertMock: vi.fn(),
  deleteManyMock: vi.fn(),
  findUniqueMock: vi.fn(),
  notifyOperatorMock: vi.fn(async () => true),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    rateLimitEntry: {
      upsert: upsertMock,
      deleteMany: deleteManyMock,
      findUnique: findUniqueMock,
    },
  },
}));
// R115-Y: the operator's notices; operatorNotice.test.ts covers the send and its caps.
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperator: notifyOperatorMock }));

const NOW = new Date("2026-11-01T12:00:00Z");

beforeEach(() => {
  upsertMock.mockReset();
  deleteManyMock.mockReset();
  findUniqueMock.mockReset();
  notifyOperatorMock.mockClear();
  deleteManyMock.mockResolvedValue({ count: 0 });
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("youtubeDailyUploadLimit", () => {
  it("defaults to 100", () => {
    expect(DEFAULT_YOUTUBE_DAILY_UPLOAD_LIMIT).toBe(100);
    expect(youtubeDailyUploadLimit({})).toBe(100);
  });

  it("parses a non-negative integer, including 0", () => {
    expect(youtubeDailyUploadLimit({ YOUTUBE_DAILY_UPLOAD_LIMIT: "50" })).toBe(50);
    expect(youtubeDailyUploadLimit({ YOUTUBE_DAILY_UPLOAD_LIMIT: " 7 " })).toBe(7);
    expect(youtubeDailyUploadLimit({ YOUTUBE_DAILY_UPLOAD_LIMIT: "0" })).toBe(0);
  });

  it.each(["abc", "", "  ", "-1", "1.5", "1e3", "10x", "NaN", "Infinity", "99999999999999999999"])(
    "falls back to 100 for %j",
    (value) => {
      expect(youtubeDailyUploadLimit({ YOUTUBE_DAILY_UPLOAD_LIMIT: value })).toBe(100);
    },
  );

  it("reads process.env by default", () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "12");
    expect(youtubeDailyUploadLimit()).toBe(12);
  });
});

describe("consumeYouTubeUploadSlot", () => {
  it("counts against the Pacific-day key and expires at the next Pacific midnight", async () => {
    upsertMock.mockResolvedValue({ count: 1 });

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });

    const call = upsertMock.mock.calls[0][0] as {
      where: { key: string };
      create: { key: string; count: number; expiresAt: Date };
    };
    expect(call.where.key).toBe("quota:youtube:videos.insert:2026-11-01");
    expect(call.create.expiresAt.toISOString()).toBe("2026-11-02T08:00:00.000Z");
  });

  it("rolls the key over at midnight Pacific, not at midnight UTC", async () => {
    upsertMock.mockResolvedValue({ count: 1 });

    await consumeYouTubeUploadSlot(new Date("2026-11-01T06:59:59Z"));
    await consumeYouTubeUploadSlot(new Date("2026-11-01T07:00:00Z"));

    const keys = upsertMock.mock.calls.map((c) => (c[0] as { where: { key: string } }).where.key);
    expect(keys).toEqual([
      "quota:youtube:videos.insert:2026-10-31",
      "quota:youtube:videos.insert:2026-11-01",
    ]);
  });

  it("allows the 100th upload and denies the 101st with the reset time", async () => {
    upsertMock.mockResolvedValueOnce({ count: 100 }).mockResolvedValueOnce({ count: 101 });

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });
    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({
      allowed: false,
      resetAt: new Date("2026-11-02T08:00:00Z"),
    });
  });

  it("honors YOUTUBE_DAILY_UPLOAD_LIMIT", async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "2");
    upsertMock.mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 3 });

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });
    expect((await consumeYouTubeUploadSlot(NOW)).allowed).toBe(false);
  });

  it('YOUTUBE_DAILY_UPLOAD_LIMIT="0" denies the first call, without touching the store', async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "0");
    // Even a store that would count 1 (and a failing one) cannot let an upload through.
    upsertMock.mockRejectedValue(new Error("db down"));

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({
      allowed: false,
      resetAt: new Date("2026-11-02T08:00:00Z"),
    });
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('treats an invalid limit ("abc") as the default 100', async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "abc");
    upsertMock.mockResolvedValueOnce({ count: 100 }).mockResolvedValueOnce({ count: 101 });

    expect((await consumeYouTubeUploadSlot(NOW)).allowed).toBe(true);
    expect((await consumeYouTubeUploadSlot(NOW)).allowed).toBe(false);
  });

  it("fails open when the store rejects (Google's own 403 is then classified)", async () => {
    upsertMock.mockRejectedValue(new Error("db down"));

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });
  });

  it("defaults now to the current time", async () => {
    upsertMock.mockResolvedValue({ count: 1 });
    await consumeYouTubeUploadSlot();
    const key = (upsertMock.mock.calls[0][0] as { where: { key: string } }).where.key;
    expect(key).toMatch(/^quota:youtube:videos\.insert:\d{4}-\d{2}-\d{2}$/);
  });
});

describe("exhaustYouTubeUploadBudget", () => {
  it("sets today's count to the limit so later uploads are denied", async () => {
    upsertMock.mockResolvedValue({ count: 100 });

    await exhaustYouTubeUploadBudget(NOW);

    expect(upsertMock).toHaveBeenCalledWith({
      where: { key: "quota:youtube:videos.insert:2026-11-01" },
      create: {
        key: "quota:youtube:videos.insert:2026-11-01",
        count: 100,
        expiresAt: new Date("2026-11-02T08:00:00Z"),
      },
      update: { count: 100 },
    });
  });

  it("uses the configured limit", async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "25");
    upsertMock.mockResolvedValue({ count: 25 });

    await exhaustYouTubeUploadBudget(NOW);

    expect((upsertMock.mock.calls[0][0] as { update: unknown }).update).toEqual({ count: 25 });
  });

  it("swallows a store error", async () => {
    upsertMock.mockRejectedValue(new Error("db down"));
    await expect(exhaustYouTubeUploadBudget(NOW)).resolves.toBeUndefined();
  });
});

// R115-Y item 1: the 100 uploads a day are the whole app's, so the operator hears
// before they run out and whenever a post has to wait for them.
describe("the operator's YouTube upload notices", () => {
  const kinds = () => notifyOperatorMock.mock.calls.map((call) => (call as unknown as [string])[0]);

  it("79 of 100 uploads: no notice", async () => {
    upsertMock.mockResolvedValue({ count: 79 });
    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });

  it("the upload that reaches 80 of 100: one notice, naming the count, the setting and the step", async () => {
    upsertMock.mockResolvedValueOnce({ count: 80 }).mockResolvedValueOnce({ count: 81 });

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });
    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: true });

    expect(kinds()).toEqual(["youtube-uploads-high"]);
    const [, subject, lines] = notifyOperatorMock.mock.calls[0] as unknown as [string, string, string[]];
    const text = [subject, ...lines].join(" ");
    expect(text).toContain("80 of 100");
    expect(text).toContain("YOUTUBE_DAILY_UPLOAD_LIMIT");
    expect(text).toContain("docs/OPERATING.md");
  });

  it("80% of a configured limit (10): the 8th upload sends it", async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "10");
    upsertMock.mockResolvedValueOnce({ count: 7 }).mockResolvedValueOnce({ count: 8 });
    await consumeYouTubeUploadSlot(NOW);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
    await consumeYouTubeUploadSlot(NOW);
    expect(kinds()).toEqual(["youtube-uploads-high"]);
  });

  it("a post that has to wait for the reset: a notice saying when the uploads come back", async () => {
    upsertMock.mockResolvedValue({ count: 101 });

    expect(await consumeYouTubeUploadSlot(NOW)).toEqual({ allowed: false, resetAt: new Date("2026-11-02T08:00:00Z") });

    expect(kinds()).toEqual(["youtube-upload-waiting"]);
    const [, , lines] = notifyOperatorMock.mock.calls[0] as unknown as [string, string, string[]];
    expect(lines.join(" ")).toContain("2026-11-02T08:00:00.000Z");
  });

  it("Google refused an upload for quota (the budget is marked used up): the same waiting notice", async () => {
    upsertMock.mockResolvedValue({ count: 100 });
    await exhaustYouTubeUploadBudget(NOW);
    expect(kinds()).toEqual(["youtube-upload-waiting"]);
  });

  it("uploads switched off on purpose (limit 0) and a store that fails: no notice", async () => {
    vi.stubEnv("YOUTUBE_DAILY_UPLOAD_LIMIT", "0");
    await consumeYouTubeUploadSlot(NOW);
    vi.unstubAllEnvs();
    upsertMock.mockRejectedValue(new Error("db down"));
    await consumeYouTubeUploadSlot(NOW);
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });
});

// R115-Y item 2: the 10,000 units a day are counted per Pacific day in the same
// store, the numbers job's own share apart, and the operator hears at 80%.
describe("recordYouTubeUnits and youtubeNumbersUnitsSpent", () => {
  const counts = new Map<string, number>();
  beforeEach(() => {
    counts.clear();
    upsertMock.mockImplementation(async (args: { where: { key: string }; create: { count: number }; update: { count: { increment: number } } }) => {
      const count = (counts.get(args.where.key) ?? 0) + args.update.count.increment;
      counts.set(args.where.key, count);
      return { count };
    });
  });

  it("the numbers job's units count toward its share and the day's total, by Pacific day", async () => {
    await recordYouTubeUnits(40, "numbers", NOW);
    await recordYouTubeUnits(50, "other", NOW);

    expect(counts.get("quota:youtube:units:2026-11-01")).toBe(90);
    expect(counts.get("quota:youtube:units:numbers:2026-11-01")).toBe(40);
    const created = upsertMock.mock.calls[0][0] as { create: { expiresAt: Date } };
    expect(created.create.expiresAt.toISOString()).toBe("2026-11-02T08:00:00.000Z");
  });

  it("nothing spent: no write", async () => {
    await recordYouTubeUnits(0, "numbers", NOW);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("reads the numbers job's units of the Pacific day (0 when none, or when the store fails)", async () => {
    findUniqueMock.mockResolvedValueOnce({ count: 4_321 });
    expect(await youtubeNumbersUnitsSpent(NOW)).toBe(4_321);
    expect(findUniqueMock).toHaveBeenCalledWith({ where: { key: "quota:youtube:units:numbers:2026-11-01" } });

    findUniqueMock.mockResolvedValueOnce(null);
    expect(await youtubeNumbersUnitsSpent(NOW)).toBe(0);

    findUniqueMock.mockRejectedValueOnce(new Error("db down"));
    expect(await youtubeNumbersUnitsSpent(NOW)).toBe(0);
  });

  it("the next Pacific day starts from nothing", async () => {
    await recordYouTubeUnits(10, "numbers", new Date("2026-11-01T06:59:59Z"));
    await recordYouTubeUnits(10, "numbers", new Date("2026-11-01T07:00:00Z"));
    expect(counts.get("quota:youtube:units:numbers:2026-10-31")).toBe(10);
    expect(counts.get("quota:youtube:units:numbers:2026-11-01")).toBe(10);
  });

  it("the operator hears once, when the day's units pass 80% of 10,000", async () => {
    expect(YOUTUBE_DAILY_UNITS).toBe(10_000);
    counts.set("quota:youtube:units:2026-11-01", 7_950);
    await recordYouTubeUnits(49, "other", NOW); // 7,999
    expect(notifyOperatorMock).not.toHaveBeenCalled();

    await recordYouTubeUnits(50, "other", NOW); // 8,049: crossed
    await recordYouTubeUnits(50, "other", NOW); // 8,099
    expect(notifyOperatorMock).toHaveBeenCalledTimes(1);
    const [kind, subject, lines] = notifyOperatorMock.mock.calls[0] as unknown as [string, string, string[]];
    expect(kind).toBe("youtube-units-high");
    expect([subject, ...lines].join(" ")).toContain("8,049 of 10,000");
  });

  it("a store that fails: nothing thrown, no notice", async () => {
    upsertMock.mockRejectedValue(new Error("db down"));
    await expect(recordYouTubeUnits(9_000, "numbers", NOW)).resolves.toBeUndefined();
    expect(notifyOperatorMock).not.toHaveBeenCalled();
  });
});
