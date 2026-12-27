import { NonRetriableError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Red team follow-up 2026-12-24: the pick's extra calls and the captions share
// one day of AI calls, 20 for an owner whose email is not confirmed. The pick,
// the budget guard and the limiter are REAL here, over an in-memory counter
// store, so a renamed counter in lib/aiGuards.ts fails this test.
const { rows, m } = vi.hoisted(() => ({
  rows: new Map<string, { key: string; count: number }>(),
  m: { pool: vi.fn(), book: vi.fn(), mark: vi.fn(), write: vi.fn(), workspace: {} as Record<string, unknown>, verified: null as Date | null },
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    rateLimitEntry: {
      findMany: async ({ where }: { where: { key: { in: string[] } } }) => where.key.in.flatMap((key) => rows.get(key) ?? []),
      upsert: async ({ where: { key } }: { where: { key: string } }) => {
        const row = { key, count: (rows.get(key)?.count ?? 0) + 1 };
        rows.set(key, row);
        return row;
      },
      deleteMany: async () => ({ count: 0 }),
    },
    workspace: { findUnique: async () => m.workspace },
    workspaceMember: {
      findMany: async () => [
        { userId: "u1", user: { email: "ana@example.com", emailVerifiedAt: m.verified, name: "Ana", createdAt: new Date() } },
      ],
    },
    autoFillRun: {
      findUnique: async () => ({
        id: "run1",
        workspaceId: "ws1",
        periodStart: new Date("2026-12-21T00:00:00Z"),
        periodEnd: new Date("2026-12-28T00:00:00Z"),
        createdAt: new Date("2026-12-17T14:00:00Z"),
      }),
      update: async () => ({}),
    },
    postJob: { findMany: async () => [], count: async () => 7 },
    mediaItem: {
      updateMany: m.mark,
      findFirst: async () => ({ mimeType: "image/jpeg", storageLocation: "https://b/0.jpg" }),
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.map((id) => ({ id, mimeType: "image/jpeg", storageLocation: "x", sizeBytes: 1, createdAt: new Date(), videoFrames: null })),
    },
    socialConnection: { findMany: async () => [{ platform: "instagram", needsReconnect: false, metadata: null }] },
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: vi.fn(async () => true) }));
vi.mock("@/lib/workspaceStatus", () => ({ withOperatorOwnership: async (_id: string, row: unknown) => row, workspaceBlock: () => null }));
vi.mock("@/lib/llm", () => ({
  resolveLlmConfig: () => ({ provider: "openai", providerLabel: "OpenAI", baseUrl: "https://llm.test/v1", apiKey: "k", textModel: "t", visionModel: "v" }),
  chatCompletionSettings: () => ({}),
}));
vi.mock("@/server/notifications/operatorNotice", () => ({ notifyOperatorAfterResponse: vi.fn(async () => {}) }));
vi.mock("./pool", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./pool")>()),
  loadAutoFillPool: m.pool,
  loadFirstFrames: async () => new Map(),
}));
vi.mock("./book", () => ({
  bookAutoFillPosts: m.book,
  platformsForFile: () => ["instagram"],
  usableAutoFillPlatforms: async () => new Set(["instagram"]),
}));
vi.mock("@/server/ai/captionWriter", () => ({ writeCaption: m.write, readRecentCaptions: async () => [] }));

import { NO_FILE_READABLE } from "./pick";
import { bookForRun, captionForRun, pickForRun } from "./run";

/** 30 files, those in `bad` refused; returns the fetch mock, whose calls are the pick's. */
function thirtyFiles(bad: number[]) {
  m.pool.mockResolvedValue(
    Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, kind: "photo", mimeType: "image/jpeg", storageLocation: `https://b/${i}.jpg`, createdAt: new Date("2026-12-10T00:00:00Z"), sender: "s" })),
  );
  const fetchMock = vi.fn(async (_url: string, init: { body: string }) => {
    const shown = [...init.body.matchAll(/https:\/\/b\/(\d+)\.jpg/g)].map((match) => Number(match[1]));
    if (shown.some((n) => bad.includes(n))) return new Response("{}", { status: 400 });
    const picks = shown.map((_, i) => ({ image: i + 1, mayShowChild: false }));
    return Response.json({ choices: [{ message: { content: JSON.stringify({ picks }) } }] });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const spentBy = (prefix: string) => [...rows.values()].find((row) => row.key.startsWith(prefix))?.count ?? 0;

/** The run's pick, captions and booking, as autoFillRun calls them. */
async function runIt() {
  const picked = await pickForRun("run1");
  const captions: { mediaItemId: string; caption: string | null }[] = [];
  for (const file of picked.chosen) captions.push({ mediaItemId: file.id, caption: await captionForRun("run1", file.id, []) });
  const times = Array.from({ length: 7 }, (_, i) => new Date(Date.UTC(2026, 11, 21 + i, 9)).toISOString());
  await bookForRun("run1", captions, times, { filesConsidered: picked.considered, leftOutForChildren: 0 });
  return captions;
}

beforeEach(() => {
  rows.clear();
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-17T14:00:00Z") });
  m.verified = null;
  m.workspace = {
    autoFillEnabledAt: new Date(),
    autoFillUserId: "u1",
    autoFillTimeZone: "UTC",
    autoFillPlatforms: ["instagram"],
    autoFillIncludeChildren: true,
    // One posting time a day: 7 captions.
    postingSlots: Array.from({ length: 7 }, (_, day) => ({ day, time: "09:00" })),
  };
  m.write.mockResolvedValue({ ok: true, caption: "A caption" });
  m.book.mockResolvedValue({ booked: 7, skipped: 0 });
  m.mark.mockResolvedValue({ count: 1 });
});

describe("a pick that has to search for bad files, on a 20-call day", () => {
  it.each([
    ["2", [7, 22]],
    ["3", [4, 14, 24]],
    ["3, each last in its part", [9, 19, 29]],
  ])("%s bad files: every caption is still written, and the run books 7 posts", async (_name, bad) => {
    const fetchMock = thirtyFiles(bad);
    const captions = await runIt();
    expect(captions).toHaveLength(7);
    expect(captions.every((entry) => entry.caption === "A caption")).toBe(true);
    expect(m.book.mock.calls[0][0].items).toHaveLength(7);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(13);
    expect(spentBy("ai:owner:u1:")).toBeLessThanOrEqual(20);
    // At least one is out for good, so the next run has less to search.
    expect(m.mark.mock.calls[0][0].where.id.in.length).toBeGreaterThan(0);
  });

  it("with most of the day already spent, keeps half of what is left for captions", async () => {
    // 11 used by hand; the pick's first call makes 12, so 8 are left: 4 to search, 4 for captions.
    const day = Math.floor(Date.now() / 86_400_000);
    rows.set(`ai:owner:u1:ai/owner-daily:${day}`, { key: `ai:owner:u1:ai/owner-daily:${day}`, count: 11 });
    const fetchMock = thirtyFiles([29]);
    const captions = await runIt();
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(5);
    expect(captions.filter((entry) => entry.caption).length).toBeGreaterThanOrEqual(4);
  });

  it("a confirmed owner's search is bounded by the pick's own limit, not the small day", async () => {
    m.verified = new Date("2026-01-01T00:00:00Z");
    const fetchMock = thirtyFiles([4, 14, 24]);
    await runIt();
    expect(fetchMock.mock.calls.length).toBeGreaterThan(13);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(24);
  });
});

// Review 2026-12-25: a retry refuses the same files, and with the day's calls
// used up its "budget" error hid the reason from the could-not-fill email.
it("every file refused: ends the run at once, with the reason, instead of retrying", async () => {
  thirtyFiles(Array.from({ length: 30 }, (_, i) => i));
  const error = await pickForRun("run1").catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(NonRetriableError);
  expect((error as Error).message).toContain(NO_FILE_READABLE);
});
