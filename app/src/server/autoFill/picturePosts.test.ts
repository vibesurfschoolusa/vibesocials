import { NonRetriableError } from "inngest";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The picture-posts step against a small in-memory database that keeps what the
 * step books, so a second try of the step meets what the first one left. The
 * writing and the drawing are canned: they have their own suites.
 */

type Row = Record<string, unknown>;
type Post = { status: string; scheduledFor: Date; autoFillRunId: string | null; workspaceId: string; words: string | null };

const m = vi.hoisted(() => ({
  store: { workspace: {} as Record<string, unknown>, run: {} as Record<string, unknown>, posts: [] as unknown[] },
  connections: vi.fn(),
  businessName: vi.fn(),
  isOwner: vi.fn(),
  write: vi.fn(),
  style: vi.fn(),
  draw: vi.fn(),
  put: vi.fn(),
  create: vi.fn(),
  daily: vi.fn(),
  storage: vi.fn(),
  ceiling: vi.fn(),
  postFindMany: vi.fn(),
  warn: vi.fn(),
}));
const posts = () => m.store.posts as Post[];

vi.mock("@/lib/db", () => ({
  prisma: {
    workspace: { findUnique: async () => ({ ...m.store.workspace }) },
    socialConnection: { findMany: m.connections },
    autoFillRun: {
      findUnique: async () => ({ ...m.store.run }),
      update: async ({ data }: { data: Row }) => Object.assign(m.store.run, data),
      updateMany: async ({ where, data }: { where: Row; data: Row }) => {
        if (where.status === m.store.run.status) Object.assign(m.store.run, data);
      },
    },
    postJob: {
      findMany: m.postFindMany,
      count: async ({ where }: { where: { workspaceId: string; autoFillRunId: string } }) =>
        posts().filter(
          (entry) =>
            entry.workspaceId === where.workspaceId &&
            entry.autoFillRunId === where.autoFillRunId &&
            entry.status !== "cancelled",
        ).length,
    },
  },
}));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), warn: m.warn, error: vi.fn() } }));
vi.mock("@/lib/workspace", () => ({ isWorkspaceOwner: m.isOwner }));
vi.mock("@/server/ai/picturePostWriter", () => ({ writePicturePosts: m.write }));
vi.mock("@/server/businessName", () => ({ readBusinessName: m.businessName }));
vi.mock("@/server/pictures/picturePost", () => ({ loadPictureStyle: m.style, drawPicture: m.draw }));
vi.mock("@vercel/blob", () => ({ put: m.put }));
vi.mock("@/server/jobs/posting", () => ({
  createPostJobOnly: m.create,
  createPostJobForExistingMedia: vi.fn(),
  MediaItemUnavailableError: class extends Error {},
}));
vi.mock("@/server/usage/workspaceUsage", () => ({ checkDailyPostLimit: m.daily, checkStorageLimit: m.storage }));
vi.mock("@/server/usage/storageCeiling", () => ({ serviceStorageRefusal: m.ceiling }));

import { isSignedInUploadKey } from "@/lib/blobKey";

import { makePicturePosts, pictureTimes } from "./picturePosts";

// Monday 21 Dec to Monday 28 Dec 2026 in Chicago, posting at 09:00 every day.
const START = new Date("2026-12-21T06:00:00.000Z");
const END = new Date("2026-12-28T06:00:00.000Z");
const day = (n: number) => `2026-12-${String(21 + n).padStart(2, "0")}T15:00:00.000Z`;
const WEEK = [0, 1, 2, 3, 4, 5, 6].map(day);
const COUNTS = { filesConsidered: 0, leftOutForChildren: 0 };
const HOUR = 3_600_000;

function text(words: string) {
  return { kind: "tip", words, detail: "A detail", caption: `Caption: ${words}`, look: "solid" };
}
function post(at: string, over: Partial<Post> = {}): Post {
  return { status: "scheduled", scheduledFor: new Date(at), autoFillRunId: "run1", workspaceId: "ws1", words: null, ...over };
}
const pictures = () => posts().filter((entry) => entry.words !== null);
const run = (times = WEEK, counts = COUNTS) => makePicturePosts("run1", counts, times);

beforeEach(() => {
  vi.resetAllMocks();
  m.store.posts = [];
  m.store.run = { id: "run1", workspaceId: "ws1", periodStart: START, periodEnd: END, status: "started", postsBooked: 0, createdAt: START };
  m.store.workspace = {
    name: "Surf Co",
    logoUrl: null,
    brandColor: "#112233",
    autoFillEnabledAt: START,
    autoFillPicturePosts: true,
    autoFillUserId: "owner-1",
    autoFillPlatforms: ["instagram", "google_business_profile", "youtube"],
  };
  m.connections.mockImplementation(async ({ where }: { where: { platform: { in: string[] } } }) =>
    ["instagram", "google_business_profile", "youtube"]
      .filter((platform) => where.platform.in.includes(platform))
      .map((platform) => ({ platform, needsReconnect: false, metadata: { locationName: "accounts/1/locations/2" } })),
  );
  m.isOwner.mockResolvedValue(true);
  m.businessName.mockResolvedValue("Surf Co");
  m.write.mockImplementation(async ({ wanted }: { wanted: number }) => ({
    ok: true,
    texts: ["One", "Two", "Three"].slice(0, wanted).map(text),
  }));
  m.style.mockResolvedValue({ name: "Surf Co", color: "#112233", logo: null });
  m.draw.mockResolvedValue(Buffer.from("jpeg"));
  m.put.mockImplementation(async (key: string) => ({ url: `https://s.public.blob.vercel-storage.com/${key}` }));
  m.daily.mockResolvedValue(null);
  m.storage.mockResolvedValue(null);
  m.ceiling.mockResolvedValue(null);
  // Answers the reads the way the database would.
  m.postFindMany.mockImplementation(async ({ where }: { where: Row }) => {
    const range = where.scheduledFor as { gte: Date; lt: Date } | undefined;
    const status = where.status as { in?: string[]; not?: string } | undefined;
    return posts()
      .filter((entry) => entry.workspaceId === where.workspaceId)
      .filter((entry) => !where.autoFillRunId || entry.autoFillRunId === where.autoFillRunId)
      .filter((entry) => !status?.in || status.in.includes(entry.status))
      .filter((entry) => !status?.not || entry.status !== status.not)
      .filter((entry) => !where.mediaItem || entry.words !== null)
      .filter((entry) => !range || (entry.scheduledFor >= range.gte && entry.scheduledFor < range.lt))
      .map((entry) => ({ ...entry, mediaItem: { pictureWords: entry.words } }));
  });
  m.create.mockImplementation(async (params: { scheduledFor: Date; autoFillRunId: string; media: { pictureWords: string } }) => {
    posts().push(post(params.scheduledFor.toISOString(), { autoFillRunId: params.autoFillRunId, words: params.media.pictureWords }));
    return { postJobId: `job-${posts().length}` };
  });
});

describe("pictureTimes", () => {
  const at = (iso: string) => new Date(iso);
  const iso = (dates: Date[]) => dates.map((date) => date.toISOString());

  it("takes the two free times furthest apart, one when there is one, none when there is none", () => {
    expect(iso(pictureTimes(WEEK.map(at), []))).toEqual([day(0), day(6)]);
    expect(iso(pictureTimes([at(day(3))], []))).toEqual([day(3)]);
    expect(pictureTimes([], [])).toEqual([]);
  });

  it("with one held in the week, takes one more, as far from it as it can", () => {
    expect(iso(pictureTimes(WEEK.map(at), [at(day(2))]))).toEqual([day(6)]);
  });

  it("with two held in the week, takes none", () => {
    expect(pictureTimes(WEEK.map(at), [at(day(0)), at(day(4))])).toEqual([]);
  });

  it("never makes three in seven days with the week before or after", () => {
    // Held on the Friday and Sunday before: Monday to Thursday would be a third in seven days.
    const chosen = pictureTimes(WEEK.map(at), [at("2026-12-18T15:00:00.000Z"), at("2026-12-20T15:00:00.000Z")]);
    const all = [at("2026-12-18T15:00:00.000Z"), at("2026-12-20T15:00:00.000Z"), ...chosen].map(Number).sort((a, b) => a - b);
    expect(chosen.length).toBeGreaterThan(0);
    for (let i = 2; i < all.length; i++) expect(all[i] - all[i - 2]).toBeGreaterThanOrEqual(7 * 24 * HOUR - 2 * HOUR);
    // Two early in the week after leave no room late in this one.
    expect(pictureTimes([at(day(6))], [at("2026-12-28T15:00:00.000Z"), at("2026-12-29T15:00:00.000Z")])).toEqual([]);
  });

  it("the same posting times two weeks running are a week apart, an hour less when the clocks change", () => {
    const before = [at("2027-03-08T15:00:00.000Z"), at("2027-03-13T15:00:00.000Z")];
    const free = [at("2027-03-15T14:00:00.000Z"), at("2027-03-20T14:00:00.000Z")];
    expect(iso(pictureTimes(free, before))).toEqual(iso(free));
  });

  it("three already close together somewhere else don't block a time far from them", () => {
    const held = ["2026-12-14T15:00:00.000Z", "2026-12-14T16:00:00.000Z", "2026-12-14T17:00:00.000Z"].map(at);
    expect(iso(pictureTimes([at(day(6))], held))).toEqual([day(6)]);
  });
});

describe("makePicturePosts with no photos at all", () => {
  it("writes, draws, stores and books two, in time order, and finishes the run", async () => {
    expect(await run()).toEqual({ booked: 2 });
    expect(m.write).toHaveBeenCalledWith({ workspaceId: "ws1", wanted: 2, route: expect.any(String) });
    expect(m.businessName).toHaveBeenCalledWith({ id: "ws1", name: "Surf Co" });
    expect(m.style).toHaveBeenCalledWith({ name: "Surf Co", logoUrl: null, brandColor: "#112233" });
    const [key, , options] = m.put.mock.calls[0];
    expect(isSignedInUploadKey(key)).toBe(true);
    expect(key).toMatch(/picture-post\.jpg$/);
    expect(options).toMatchObject({ access: "public", contentType: "image/jpeg" });
    expect(m.create.mock.calls.map(([params]) => params)).toEqual(
      [
        ["One", day(0)],
        ["Two", day(6)],
      ].map(([words, at], index) => ({
        userId: "owner-1",
        workspaceId: "ws1",
        media: {
          storageLocation: `https://s.public.blob.vercel-storage.com/${m.put.mock.calls[index][0]}`,
          originalFilename: "picture-post.jpg",
          mimeType: "image/jpeg",
          sizeBytes: 4,
          altText: `${words}. A detail`,
          pictureWords: words,
        },
        baseCaption: `Caption: ${words}`,
        intent: "scheduled",
        scheduledFor: new Date(at),
        // Never Google, and YouTube takes no picture.
        targetPlatforms: ["instagram"],
        autoFillRunId: "run1",
      })),
    );
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 2, emptyTimes: 5, filesConsidered: 0 });
  });

  it("run a second time, books nothing more and asks no AI", async () => {
    await run();
    m.write.mockClear();
    expect(await run()).toEqual({ booked: 2, reason: "no_time" });
    expect(posts()).toHaveLength(2);
    expect(m.write).not.toHaveBeenCalled();
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 2, emptyTimes: 5 });
  });

  it("died after one post: the next try books only the other one", async () => {
    posts().push(post(day(0), { words: "One" }));
    expect(await run()).toEqual({ booked: 2 });
    expect(m.write).toHaveBeenCalledWith(expect.objectContaining({ wanted: 1 }));
    expect(pictures().map((entry) => entry.scheduledFor.toISOString())).toEqual([day(0), day(6)]);
    expect(m.store.run).toMatchObject({ postsBooked: 2, emptyTimes: 5 });
  });

  it("an error after the first post is logged and the run goes on to its email", async () => {
    m.draw.mockResolvedValueOnce(Buffer.from("jpeg")).mockRejectedValueOnce(new Error("no memory"));
    expect(await run()).toEqual({ booked: 1, reason: "failed" });
    expect(m.warn).toHaveBeenCalled();
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 1, emptyTimes: 6 });
  });

  it("a booking stored although its answer was lost counts: the step doesn't fail", async () => {
    const create = m.create.getMockImplementation()!;
    m.create.mockImplementation(async (params) => {
      await create(params);
      throw new Error("connection reset");
    });
    expect(await run()).toEqual({ booked: 1, reason: "failed" });
  });

  it.each([
    ["the AI is unavailable", { ok: false, reason: "ai_unavailable" }, false],
    ["the AI budget couldn't be read", { ok: false, reason: "ai_budget", quota: { allowed: false, unavailable: true } }, false],
    ["the AI budget is spent", { ok: false, reason: "ai_budget", quota: { allowed: false } }, true],
  ])("%s: fails, and the run is not left done", async (_name, answer, final) => {
    m.write.mockResolvedValue(answer);
    const error = await run().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect(error instanceof NonRetriableError).toBe(final);
    expect(m.store.run.status).toBe("started");
  });

  it.each(["no_source", "nothing_to_say", "language"])("%s is the business's own reason: no failure", async (reason) => {
    m.write.mockResolvedValue({ ok: false, reason });
    expect(await run()).toEqual({ booked: 0, reason });
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 0, emptyTimes: 7 });
    expect(m.create).not.toHaveBeenCalled();
  });
});

describe("makePicturePosts after the photos", () => {
  const counts = { filesConsidered: 3, leftOutForChildren: 1 };
  beforeEach(() => {
    m.store.posts = [post(day(0)), post(day(3))];
    // As `book` left it.
    Object.assign(m.store.run, { status: "done", postsBooked: 2, emptyTimes: 5, filesConsidered: 3, leftOutForChildren: 1 });
  });

  it("fills only times the photos left, and keeps the run's counts", async () => {
    expect(await run(WEEK, counts)).toEqual({ booked: 4 });
    expect(pictures().map((entry) => entry.scheduledFor.toISOString())).toEqual([day(1), day(6)]);
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 4, emptyTimes: 3, filesConsidered: 3, leftOutForChildren: 1 });
  });

  it("no time left: no AI is asked", async () => {
    expect(await run([day(0), day(3)], counts)).toEqual({ booked: 2, reason: "no_time" });
    expect(m.write).not.toHaveBeenCalled();
  });

  it("the AI down is logged, and the photos' run stays done with its counts", async () => {
    m.write.mockResolvedValue({ ok: false, reason: "ai_unavailable" });
    expect(await run(WEEK, counts)).toEqual({ booked: 2, reason: "failed" });
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 2, emptyTimes: 5 });
  });

  // The email stays silent about a run whose posts the owner has all cancelled,
  // which it sees from the number booked (emailKind, autoFillEmail.ts).
  it("photos cancelled meanwhile and no picture made: the number booked stands", async () => {
    for (const entry of posts()) entry.status = "cancelled";
    m.write.mockResolvedValue({ ok: false, reason: "nothing_to_say" });
    expect(await run(WEEK, counts)).toEqual({ booked: 0, reason: "nothing_to_say" });
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 2 });
  });

  it("files came in but the booking made no post: an AI failure still fails the run, so tomorrow tries again", async () => {
    m.store.posts = [];
    Object.assign(m.store.run, { postsBooked: 0 });
    m.write.mockResolvedValue({ ok: false, reason: "ai_unavailable" });
    await expect(run(WEEK, counts)).rejects.toThrow();
    // `book` had marked it done; markRunFailed leaves a done run alone.
    expect(m.store.run.status).toBe("started");
  });
});

describe("what the step reads again", () => {
  it.each([
    ["auto-fill off", { autoFillEnabledAt: null }, "off"],
    ["the switch off", { autoFillPicturePosts: false }, "switched_off"],
    ["only Google and YouTube ticked", { autoFillPlatforms: ["google_business_profile", "youtube"] }, "no_platform"],
  ])("%s: nothing is written or booked, and the run is finished", async (_name, change, reason) => {
    Object.assign(m.store.workspace, change);
    expect(await run()).toEqual({ booked: 0, reason });
    expect(m.write).not.toHaveBeenCalled();
    expect(m.store.run).toMatchObject({ status: "done", postsBooked: 0, emptyTimes: 7 });
  });

  it("the person who turned it on is no longer an owner: nothing is made", async () => {
    m.isOwner.mockResolvedValue(false);
    expect(await run()).toEqual({ booked: 0, reason: "owner_gone" });
    expect(m.isOwner).toHaveBeenCalledWith("owner-1", "ws1");
    expect(m.write).not.toHaveBeenCalled();
  });

  it.each([
    ["the plan's storage", () => m.storage.mockResolvedValue({ error: "full", code: "x" })],
    ["the service's storage", () => m.ceiling.mockResolvedValue({ error: "full", code: "x" })],
  ])("%s full: no AI is asked", async (_name, fill) => {
    fill();
    expect(await run()).toEqual({ booked: 0, reason: "storage_full" });
    expect(m.ceiling.mock.calls.every(([id, audience]) => id === "ws1" && audience === "signed-in")).toBe(true);
    expect(m.write).not.toHaveBeenCalled();
  });

  it.each([
    ["the switch", { autoFillPicturePosts: false }, "switched_off"],
    ["auto-fill", { autoFillEnabledAt: null }, "off"],
  ])("%s turned off while the AI writes: nothing is stored or booked", async (_name, change, reason) => {
    m.write.mockImplementation(async () => {
      Object.assign(m.store.workspace, change);
      return { ok: true, texts: [text("One"), text("Two")] };
    });
    expect(await run()).toEqual({ booked: 0, reason });
    expect(m.put).not.toHaveBeenCalled();
    expect(m.create).not.toHaveBeenCalled();
  });

  it("turned off after the first post: the second is not made", async () => {
    m.draw.mockImplementationOnce(async () => Buffer.from("jpeg")).mockImplementationOnce(async () => {
      m.store.workspace.autoFillPicturePosts = false;
      return Buffer.from("jpeg");
    });
    expect(await run()).toEqual({ booked: 1 });
    expect(posts()).toHaveLength(1);
  });

  it("a time someone took while the AI wrote is passed over", async () => {
    m.write.mockImplementation(async () => {
      posts().push(post(day(0), { autoFillRunId: null }));
      return { ok: true, texts: [text("One")] };
    });
    await run();
    expect(pictures()[0].scheduledFor.toISOString()).toBe(day(1));
  });

  it("a cancelled picture frees its place; another workspace's pictures don't count", async () => {
    posts().push(post(day(1), { words: "A", status: "cancelled" }));
    posts().push(post(day(2), { words: "B", workspaceId: "ws2" }), post(day(3), { words: "C", workspaceId: "ws2" }));
    expect(await run()).toEqual({ booked: 2 });
  });

  it("two pictures already out this week, one of them failed: none is made", async () => {
    posts().push(post(day(1), { words: "A", autoFillRunId: "run0", status: "failed" }));
    posts().push(post(day(2), { words: "B", autoFillRunId: null, status: "completed" }));
    expect(await run()).toEqual({ booked: 0, reason: "no_time" });
    expect(m.write).not.toHaveBeenCalled();
  });

  // Mon 00:30 and Sun 23:30 are within the two hours the clock change needs.
  it("never a third in the run's own week, even between its first and last hour", async () => {
    const [first, last] = ["2026-12-21T06:30:00.000Z", "2026-12-28T05:30:00.000Z"];
    posts().push(post(first, { words: "A" }), post(last, { words: "B" }));
    expect(await run([first, day(3), last])).toEqual({ booked: 2, reason: "no_time" });
  });

  it("a day at its post limit is passed over for another day", async () => {
    m.daily.mockImplementation(async ({ day: at }: { day: Date }) =>
      at.toISOString() === day(0) ? { error: "limit", code: "x" } : null,
    );
    expect(await run()).toEqual({ booked: 2 });
    expect(m.daily).toHaveBeenCalledWith({ workspaceId: "ws1", day: new Date(day(0)), mode: "schedule" });
    expect(pictures().map((entry) => entry.scheduledFor.toISOString())).toEqual([day(1), day(6)]);
  });

  it("every day at its limit: nothing is stored", async () => {
    m.daily.mockResolvedValue({ error: "limit", code: "x" });
    expect(await run()).toEqual({ booked: 0, reason: "daily_limit" });
    expect(m.put).not.toHaveBeenCalled();
  });
});
